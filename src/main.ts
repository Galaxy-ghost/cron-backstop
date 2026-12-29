#!/usr/bin/env node
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { auditRepo } from "./audit.ts";
import { GitHub, StatusError, parseRepo } from "./github.ts";
import { Backstop } from "./guard.ts";
import type { Alert } from "./guard.ts";
import { duration } from "./pages.ts";
import { Store } from "./store.ts";
import { createWeb } from "./web.ts";

const USAGE = `Usage:
  cron-backstop audit <owner/name> [--days 14] [--json]
  cron-backstop serve [--host 127.0.0.1] [--port 8787] [--public-host cron.example.com] [--db data/cron-backstop.db]

Environment:
  GITHUB_TOKEN        Fine-grained token. Audit needs Contents and Actions read. Serve needs Actions write.
  ALERT_WEBHOOK_URL   Optional Slack or Discord webhook for alerts.
  ADMIN_PASSWORD      Required with --public-host, or when --host is not a loopback address.`;

const TICK_MS = 60_000;
const SYNC_MS = 15 * 60_000;
const LOOPBACK = ["127.0.0.1", "localhost", "[::1]", "::1"];

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    days: { type: "string", default: "14" },
    grace: { type: "string", default: "15" },
    json: { type: "boolean", default: false },
    host: { type: "string", default: "127.0.0.1" },
    port: { type: "string", default: "8787" },
    "public-host": { type: "string", multiple: true, default: [] },
    db: { type: "string", default: "data/cron-backstop.db" },
    help: { type: "boolean", default: false },
  },
});

const [command, target] = positionals;
if (values.help || (command !== "audit" && command !== "serve")) exit(USAGE, values.help ? 0 : 2);

const token = process.env["GITHUB_TOKEN"] ?? "";
if (!token) exit("Set GITHUB_TOKEN. With the GitHub CLI: GITHUB_TOKEN=$(gh auth token)", 2);
const days = wholeNumber("--days", values.days, 1, 90);
const graceMinutes = wholeNumber("--grace", values.grace, 1, 1440);
const github = new GitHub(token, process.env["GITHUB_API_URL"] ?? "https://api.github.com");

if (command === "audit") await runAudit();
else runServer();

async function runAudit(): Promise<void> {
  const repo = parseRepo(target ?? "");
  if (!repo) exit(USAGE, 2);
  const audit = await auditRepo(github, repo, { days, graceMs: graceMinutes * 60_000, now: new Date() }).catch((error: unknown) => {
    if (error instanceof StatusError) exit(`GitHub said ${error.status}: ${error.message}`, 1);
    throw error;
  });
  if (values.json) return console.log(JSON.stringify(audit, null, 2));
  if (audit.workflows.length === 0) return console.log(`${repo} has no scheduled workflows.`);
  console.log(`${repo}, last ${days} days\n`);
  console.table(audit.workflows.map(({ path, spec, state, summary }) => ({
    workflow: path.replace(".github/workflows/", ""),
    cron: spec.crons.map((c) => c.expr).join(", "),
    due: summary.due,
    "never ran": summary.missed,
    "on time": summary.onTime,
    "typical delay": summary.medianDelayMs === null ? "–" : duration(summary.medianDelayMs),
    worst: summary.maxDelayMs === null ? "–" : duration(summary.maxDelayMs),
    "can be covered": state !== "active" ? state : spec.dispatch === "ready" ? (spec.eventChecks.length ? "check event_name" : "yes") : spec.dispatch,
  })));
}

function runServer(): void {
  const password = process.env["ADMIN_PASSWORD"] || null;
  const reachable = !LOOPBACK.includes(values.host) || values["public-host"].length > 0;
  if (reachable && !password) exit("Set ADMIN_PASSWORD before other people can reach this server.", 2);
  const port = wholeNumber("--port", values.port, 0, 65535);
  mkdirSync(dirname(values.db), { recursive: true });
  const store = new Store(values.db);
  const backstop = new Backstop(github, store, webhookAlert(process.env["ALERT_WEBHOOK_URL"] || null));
  const web = createWeb({ github, store, backstop, allowedHosts: [...LOOPBACK, ...values["public-host"]], password, days, graceMinutes });
  web.listen(port, values.host, () => console.log(`Cron Backstop on http://${values.host}:${(web.address() as { port: number }).port}`));

  let syncedAt = 0;
  let timer: NodeJS.Timeout;
  const loop = async () => {
    const now = new Date();
    if (now.getTime() - syncedAt >= SYNC_MS) {
      await backstop.syncGuards(now);
      syncedAt = now.getTime();
    }
    await backstop.tick(now);
    timer = setTimeout(loop, Math.max(1000, TICK_MS - (Date.now() - now.getTime())));
  };
  void loop();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      clearTimeout(timer);
      web.close();
      web.closeAllConnections();
      store.close();
      process.exit(0);
    });
  }
}

function webhookAlert(url: string | null): Alert {
  return async (message) => {
    console.log(`${new Date().toISOString()} ${message}`);
    if (!url) return;
    const field = /^https:\/\/(?:\w+\.)?discord(?:app)?\.com\//.test(url) ? "content" : "text";
    const response = await fetch(url, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ [field]: message }), signal: AbortSignal.timeout(10_000),
    }).catch((error: Error) => error);
    if (response instanceof Error || !response.ok) console.error(`The alert webhook failed: ${response instanceof Error ? response.message : response.status}`);
  };
}

function wholeNumber(name: string, text: string, min: number, max: number): number {
  const value = Number(text);
  if (!Number.isInteger(value) || value < min || value > max) exit(`${name} must be a whole number from ${min} to ${max}`, 2);
  return value;
}

function exit(message: string, code: number): never {
  (code === 0 ? console.log : console.error)(message);
  process.exit(code);
}
