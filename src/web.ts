import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import { auditRepo } from "./audit.ts";
import { StatusError, parseRepo } from "./github.ts";
import type { GitHub, Repo } from "./github.ts";
import type { Backstop } from "./guard.ts";
import type { Html } from "./html.ts";
import { auditPage, errorPage, homePage } from "./pages.ts";
import type { GuardSettings, Store } from "./store.ts";

export type WebOptions = {
  github: GitHub;
  store: Store;
  backstop: Backstop;
  /** Host names the server answers to. Anything else is refused, which stops DNS rebinding. */
  allowedHosts: string[];
  password: string | null;
  days: number;
  graceMinutes: number;
};

type Reply = { status: number; headers: Record<string, string>; body: string };

const STYLE = readFileSync(new URL("./style.css", import.meta.url), "utf8");
const MAX_FORM_BYTES = 64 * 1024;

export function createWeb(options: WebOptions): Server {
  return createServer(async (request, response) => {
    const reply = await handle(request, options).catch((error: unknown) => toErrorReply(error));
    response.writeHead(reply.status, {
      "content-security-policy": "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "x-content-type-options": "nosniff", "referrer-policy": "same-origin", "cache-control": "no-store", ...reply.headers,
    });
    response.end(reply.body);
  });
}

async function handle(request: IncomingMessage, options: WebOptions): Promise<Reply> {
  const { github, store, backstop } = options;
  const refusal = refuse(request, options);
  if (refusal) return refusal;

  const url = new URL(request.url ?? "/", "http://localhost");
  const route = `${request.method} ${url.pathname}`;

  if (route === "GET /style.css") return { status: 200, headers: { "content-type": "text/css" }, body: STYLE };
  if (route === "GET /") return page(200, renderHome(store, null));
  if (route === "GET /audit") {
    const repo = parseRepo(url.searchParams.get("repo") ?? "");
    if (!repo) return page(400, renderHome(store, "Write the repository as owner/name."));
    const audit = await auditRepo(github, repo, { days: options.days, graceMs: options.graceMinutes * 60_000, now: new Date() });
    return page(200, auditPage(audit, new Set(store.listGuards().map((g) => g.workflowId)), options.days, options.graceMinutes));
  }
  if (route === "POST /guards") {
    const { repo, workflowId, settings } = parseGuardForm(await readForm(request));
    await backstop.addGuard(repo, workflowId, settings, new Date());
    return redirect("/");
  }
  const removal = /^POST \/guards\/(\d+)\/remove$/.exec(route);
  if (removal) {
    store.removeGuard(Number(removal[1]));
    return redirect("/");
  }
  return page(404, errorPage("Page not found", "Check the address."));
}

function renderHome(store: Store, error: string | null): Html {
  return homePage(store.listGuards().map((guard) => ({ guard, rows: store.listSlots(guard.workflowId, 14) })), error);
}

function refuse(request: IncomingMessage, { allowedHosts, password }: WebOptions): Reply | null {
  const host = (request.headers.host ?? "").replace(/:\d+$/, "");
  if (!allowedHosts.includes(host)) return page(421, errorPage("Unknown host name", "Add it with --public-host."));
  const site = request.headers["sec-fetch-site"];
  if (request.method === "POST" && site !== "same-origin") return page(403, errorPage("Refused", "This form was sent from another site."));
  if (password !== null && !passwordMatches(request.headers.authorization, password)) {
    return { status: 401, headers: { "www-authenticate": 'Basic realm="Cron Backstop"' }, body: "Password required" };
  }
  return null;
}

function passwordMatches(header: string | undefined, password: string): boolean {
  const given = Buffer.from(header?.replace(/^Basic /, "") ?? "", "base64").toString().replace(/^[^:]*:/, "");
  const digest = (text: string) => createHash("sha256").update(text).digest();
  return timingSafeEqual(digest(given), digest(password));
}

async function readForm(request: IncomingMessage): Promise<URLSearchParams> {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > MAX_FORM_BYTES) throw new StatusError(413, "The form is too large");
  }
  return new URLSearchParams(body);
}

function parseGuardForm(form: URLSearchParams): { repo: Repo; workflowId: number; settings: GuardSettings } {
  const repo = parseRepo(form.get("repo") ?? "");
  const workflowId = Number(form.get("workflowId"));
  const graceMinutes = Number(form.get("graceMinutes"));
  const lateRun = form.get("lateRun");
  if (!repo || !Number.isSafeInteger(workflowId) || workflowId <= 0) throw new StatusError(400, "The form does not name a workflow");
  if (!Number.isInteger(graceMinutes) || graceMinutes < 1 || graceMinutes > 1440) throw new StatusError(400, "The wait must be 1 to 1440 whole minutes");
  if (lateRun !== "allow" && lateRun !== "cancel") throw new StatusError(400, "Choose what happens to GitHub's late run");
  const inputs = Object.fromEntries([...form].flatMap(([key, value]) => (key.startsWith("input.") && value.trim() ? [[key.slice(6), value.trim()]] : [])));
  return { repo, workflowId, settings: { graceMinutes, lateRun, inputs } };
}

function toErrorReply(error: unknown): Reply {
  if (error instanceof StatusError) {
    const title = { 404: "Not found on GitHub", 401: "GitHub rejected the token", 403: "GitHub refused the request" }[error.status] ?? "That did not work";
    return page(error.status, errorPage(title, `${error.message}.`));
  }
  console.error(error);
  return page(502, errorPage("GitHub did not answer", "Try again in a minute."));
}

function page(status: number, content: Html): Reply {
  return { status, headers: { "content-type": "text/html; charset=utf-8" }, body: content.text };
}

function redirect(location: string): Reply {
  return { status: 303, headers: { location }, body: "" };
}
