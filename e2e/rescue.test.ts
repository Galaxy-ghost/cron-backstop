/**
 * Starts real runs on GitHub. Needs GITHUB_TOKEN with Actions write, and E2E_REPO: a repository of yours
 * whose tick.yml has `schedule: "*\/5 * * * *"` and `workflow_dispatch:` (see README).
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { GitHub, parseRepo } from "../src/github.ts";
import { Backstop } from "../src/guard.ts";
import { latestSlot } from "../src/schedule.ts";
import { Store } from "../src/store.ts";

const MINUTE = 60_000;
const repo = parseRepo(process.env["E2E_REPO"] ?? "");
assert(repo, "Set E2E_REPO to owner/name");
const github = new GitHub(process.env["GITHUB_TOKEN"] ?? "", "https://api.github.com");
const settings = { graceMinutes: 1, lateRun: "cancel", inputs: { note: "e2e" } } as const;
const newDb = () => join(mkdtempSync(join(tmpdir(), "cron-backstop-")), "test.db");

test("starts an overdue slot exactly once, across repeats, a restart and a crash", async () => {
  const { workflows } = await github.listWorkflows(repo);
  const workflow = workflows.find((w) => w.path.endsWith("/tick.yml"));
  assert(workflow, "tick.yml is missing");
  const now = new Date();
  const slotAt = latestSlot([{ expr: "*/5 * * * *", timezone: "UTC" }], new Date(now.getTime() - 60 * MINUTE), new Date(now.getTime() - MINUTE))!;
  const runsSinceSlot = async () => (await github.listRuns(repo, workflow.id, slotAt, null)).runs;
  assert.equal((await runsSinceSlot()).length, 0, "A run already served this slot. Try again after the next five-minute mark");

  const alerts: string[] = [];
  const alert = async (message: string) => void alerts.push(message);
  const db = newDb();
  const first = new Store(db);
  const backstop = new Backstop(github, first, alert);
  await backstop.addGuard(repo, workflow.id, settings, new Date(now.getTime() - 60 * MINUTE));
  await backstop.tick(now);

  const row = first.getSlot(workflow.id, slotAt);
  assert.equal(row?.state, "rescued", row?.error ?? "no decision was recorded");
  assert.match(alerts[0]!, /GitHub had not started it/);
  assert.equal((await github.getRun(repo, row.runId!)).event, "workflow_dispatch");

  await backstop.tick(now);
  first.close();
  const reopened = new Store(db);
  await new Backstop(github, reopened, alert).tick(now);

  // A process that died between claiming the slot and hearing back from GitHub.
  const crashed = new Store(newDb());
  const recovering = new Backstop(github, crashed, alert);
  await recovering.addGuard(repo, workflow.id, settings, new Date(now.getTime() - 60 * MINUTE));
  crashed.claimSlot({ ...row, state: "dispatching", runId: null, runUrl: null, runAt: null });
  for (let i = 0; i < 10 && (await runsSinceSlot()).length === 0; i++) await sleep(1000);
  await recovering.tick(now);
  assert.equal(crashed.getSlot(workflow.id, slotAt)?.runId, row.runId, "recovery should adopt the run that exists");
  crashed.close();

  assert.deepEqual((await runsSinceSlot()).filter((r) => r.event === "workflow_dispatch").map((r) => r.id), [row.runId]);

  const again = new Backstop(github, reopened, alert);
  for (let i = 0; i < 30 && reopened.getSlot(workflow.id, slotAt)?.conclusion === null; i++) {
    await sleep(3000);
    await again.tick(now);
  }
  assert.equal(reopened.getSlot(workflow.id, slotAt)?.conclusion, "success");
  reopened.close();
});
