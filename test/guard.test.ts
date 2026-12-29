import assert from "node:assert/strict";
import { test } from "node:test";
import { GitHub, parseRepo } from "../src/github.ts";
import { Backstop } from "../src/guard.ts";
import { Store } from "../src/store.ts";
import type { Guard } from "../src/store.ts";

/**
 * Decisions that must not start a run, checked against a real public repository. Moving `now` picks the
 * situation. e2e/ covers the decision that does start one.
 */
const token = process.env["GITHUB_TOKEN"] ?? "";
const live = { skip: token ? false : "set GITHUB_TOKEN to run against GitHub" };
const github = new GitHub(token, "https://api.github.com");
const daily = [{ expr: "15 3 * * *", timezone: "UTC" }];
const guard: Guard = {
  workflowId: 325157348, repo: parseRepo("CoderLine/alphaTab")!, path: ".github/workflows/auto-close-unaddressed.yml", name: "Auto-close", defaultBranch: "develop",
  crons: daily, graceMinutes: 15, lateRun: "allow", inputs: {}, activeFrom: new Date("2026-12-01T00:00:00Z"), problem: null,
};

function setup(overrides: Partial<Guard>) {
  const store = new Store(":memory:");
  const alerts: string[] = [];
  store.saveGuard({ ...guard, ...overrides });
  return { store, alerts, backstop: new Backstop(github, store, async (message) => void alerts.push(message)) };
}

/** A day far enough ahead that GitHub has no runs for it. */
function future(time: string): Date {
  return new Date(`${new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10)}T${time}Z`);
}

test("counts GitHub's own run and reads how it ended", live, async () => {
  const { store, backstop, alerts } = setup({});
  const now = new Date("2026-12-28T12:00:00Z");
  await backstop.tick(now);
  await backstop.tick(now);
  const row = store.getSlot(guard.workflowId, new Date("2026-12-28T03:15:00Z"));
  assert.deepEqual([row?.state, row?.runId, row?.conclusion, alerts.length], ["github", 52283184084, "success", 0]);
});

test("does not start a slot that only the old schedule had", live, async () => {
  const { store, backstop } = setup({ crons: [{ expr: "0 9 * * *", timezone: "UTC" }] });
  await backstop.tick(future("09:20:00"));
  assert.deepEqual(store.listSlots(guard.workflowId, 5), []);
  assert.deepEqual(store.getGuard(guard.workflowId)?.crons, daily);
});

test("reports a slot instead of starting it when it wakes up too late", live, async () => {
  const { store, backstop, alerts } = setup({});
  await backstop.tick(future("18:00:00"));
  assert.match(store.getSlot(guard.workflowId, future("03:15:00"))?.error ?? "", /too late to start it/);
  assert.equal(alerts.length, 1);
});

test("a deleted run does not stop later slots from being checked", live, async () => {
  const { store, backstop } = setup({});
  const slotAt = new Date("2026-12-27T03:15:00Z"), nextSlotAt = new Date("2026-12-28T03:15:00Z");
  store.claimSlot({ workflowId: guard.workflowId, slotAt, nextSlotAt, state: "rescued", decidedAt: slotAt, runId: 1, runUrl: "", runAt: slotAt, conclusion: null, lateRunId: null, lateRunAt: null, error: null });
  await backstop.tick(new Date("2026-12-28T12:00:00Z"));
  assert.equal(store.getSlot(guard.workflowId, slotAt)?.conclusion, "deleted");
  assert.equal(store.getSlot(guard.workflowId, nextSlotAt)?.state, "github");
});

test("refuses a wait as long as the gap between runs", live, async () => {
  const { backstop } = setup({});
  await assert.rejects(backstop.addGuard(guard.repo, guard.workflowId, { graceMinutes: 1440, lateRun: "allow", inputs: {} }, new Date()), /1440 min apart/);
});
