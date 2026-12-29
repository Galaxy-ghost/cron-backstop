import assert from "node:assert/strict";
import { test } from "node:test";
import { latestSlot, matchRuns, parseWorkflow, shortestGap, slotsBetween, summarize } from "../src/schedule.ts";
import type { CronLine, Run } from "../src/schedule.ts";

const HOUR = 3_600_000;
const utc = (expr: string): CronLine => ({ expr, timezone: "UTC" });
const at = (iso: string) => new Date(`2026-${iso}Z`);
const iso = (dates: Date[]) => dates.map((d) => d.toISOString().slice(5, 16));

function run(id: number, createdAt: string): Run {
  return { id, event: "schedule", branch: "main", createdAt: at(createdAt), status: "completed", conclusion: "success", url: "" };
}

test("reads crons, time zones and dispatch readiness from every way `on:` can be written", () => {
  const spec = parseWorkflow(`
on:
  schedule:
    - cron: '30 5 * * 1'
      timezone: Europe/Berlin
    - cron: not a cron
  workflow_dispatch:
    inputs:
      web: { required: true }
      region: { required: true, default: eu }
jobs: {}`);
  assert.deepEqual(spec.crons, [{ expr: "30 5 * * 1", timezone: "Europe/Berlin" }]);
  assert.equal(spec.dispatch, "needs-inputs");
  assert.deepEqual(spec.inputs, ["web", "region"]);
  assert.deepEqual(spec.requiredInputs, ["web"]);

  assert.equal(parseWorkflow("on: workflow_dispatch").dispatch, "ready");
  assert.equal(parseWorkflow("on: [push, workflow_dispatch]").dispatch, "ready");
  assert.equal(parseWorkflow("on:\n  workflow_dispatch:\n  push:").dispatch, "ready");
  assert.equal(parseWorkflow("on:\n  schedule: [{cron: '0 0 * * *'}]").dispatch, "no-trigger");
});

test("finds the lines that behave differently under a dispatch, but not comments", () => {
  const { eventChecks } = parseWorkflow(`on: push
# github.event_name == 'schedule'
jobs:
  a:
    if: github.event_name == 'schedule' || inputs.web
  b:
    if: github.event_name == 'push'
  c:
    if: github.event.schedule == '0 0 * * *'`);
  assert.deepEqual(eventChecks.map((c) => c.line), [5, 9]);
});

test("slots follow the time zone, GitHub's offset steps and its five-minute floor", () => {
  assert.deepEqual(iso(slotsBetween([{ expr: "0 9 * * *", timezone: "America/New_York" }], at("10-31T00:00:00"), at("11-02T23:00:00"))),
    ["10-31T13:00", "11-01T14:00", "11-02T14:00"]);
  assert.deepEqual(iso(slotsBetween([utc("20/15 * * * *")], at("12-01T00:00:00"), at("12-01T00:59:00"))),
    ["12-01T00:20", "12-01T00:35", "12-01T00:50"]);
  assert.equal(slotsBetween([utc("* * * * *")], at("12-01T00:00:00"), at("12-01T00:59:00")).length, 12);
});

test("a cron faster than GitHub allows gives the same slots wherever the window starts", () => {
  const everyMinute = [utc("* * * * *")];
  for (const minute of ["11:01", "11:02", "11:04"]) assert.deepEqual(latestSlot(everyMinute, at("12-01T00:00:00"), at(`12-01T${minute}:30`)), at("12-01T11:00:00"));
  assert.deepEqual(iso(slotsBetween(everyMinute, at("12-01T10:57:00"), at("12-01T11:06:00"))), ["12-01T11:00", "12-01T11:05"]);
});

test("the shortest gap looks across all cron lines", () => {
  assert.equal(shortestGap([utc("0 9 * * *"), utc("30 9 * * *")], at("12-01T00:00:00")), HOUR / 2);
  assert.equal(shortestGap([utc("0 0 1 1 *")], at("06-01T00:00:00")), null);
});

test("two cron lines due at the same minute are one slot", () => {
  assert.deepEqual(iso(slotsBetween([utc("0 0 * * *"), utc("0 */12 * * *")], at("12-01T00:00:00"), at("12-01T23:00:00"))), ["12-01T00:00", "12-01T12:00"]);
});

test("latestSlot looks back as far as a rare cron needs, but never before the start", () => {
  assert.deepEqual(latestSlot([utc("0 0 1 1 *")], at("01-01T00:00:00"), at("12-29T00:00:00")), at("01-01T00:00:00"));
  assert.equal(latestSlot([utc("0 0 * * *")], at("12-29T08:00:00"), at("12-29T09:00:00")), null);
});

test("reproduces the delays alphaTab's maintainer worked out by hand (community discussion 215675)", () => {
  const runs = [run(1, "12-01T20:54:01"), run(2, "12-03T02:01:16"), run(3, "12-04T04:07:33"), run(4, "12-05T11:47:31")];
  const now = at("12-05T12:00:00");
  const slots = matchRuns(slotsBetween([utc("15 3 * * *")], at("12-01T00:00:00"), now), runs, now);
  assert.deepEqual(slots.map((s) => (s.kind === "ran" ? `+${(s.delayMs / HOUR).toFixed(1)}` : s.kind)), ["+17.7", "+22.8", "missed", "+0.9", "+8.5"]);
});

test("a slot counts as missed once a later one ran or a day has passed, and until then as waiting", () => {
  const slots = slotsBetween([utc("0 * * * *")], at("12-01T00:00:00"), at("12-01T03:30:00"));
  const kinds = matchRuns(slots, [run(1, "12-01T02:10:00")], at("12-01T03:30:00")).map((s) => s.kind);
  assert.deepEqual(kinds, ["missed", "missed", "ran", "waiting"]);
  assert.deepEqual(matchRuns([at("12-01T00:00:00")], [], at("12-02T00:00:01")).map((s) => s.kind), ["missed"]);
});

test("runs are paired with slots in order, so the worst delay is not overstated", () => {
  const slots = [at("12-01T00:00:00"), at("12-01T01:00:00")];
  const matched = matchRuns(slots, [run(1, "12-01T01:05:00"), run(2, "12-01T01:20:00")], at("12-01T02:00:00"));
  assert.deepEqual(matched.map((s) => s.kind === "ran" && [s.run.id, s.delayMs / 60_000]), [[1, 65], [2, 20]]);
});

test("the summary leaves waiting slots out of the total", () => {
  const slots = matchRuns([at("12-01T00:00:00"), at("12-01T01:00:00"), at("12-01T02:00:00")], [run(1, "12-01T01:05:00")], at("12-01T02:01:00"));
  assert.deepEqual(summarize(slots, 15 * 60_000), { due: 2, ran: 1, missed: 1, onTime: 1, medianDelayMs: 300_000, maxDelayMs: 300_000 });
});
