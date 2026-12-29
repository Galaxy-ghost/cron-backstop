import assert from "node:assert/strict";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { GitHub } from "../src/github.ts";
import { Backstop } from "../src/guard.ts";
import { Store } from "../src/store.ts";
import type { Guard, SlotRow } from "../src/store.ts";
import { createWeb } from "../src/web.ts";

/** Real server, real SQLite and, when GITHUB_TOKEN is set, the real GitHub API. */
const token = process.env["GITHUB_TOKEN"] ?? "";
const live = { skip: token ? false : "set GITHUB_TOKEN to run against GitHub" };
const github = new GitHub(token, "https://api.github.com");
const store = new Store(":memory:");
const web = createWeb({
  github, store, backstop: new Backstop(github, store, async () => {}),
  allowedHosts: ["127.0.0.1"], password: "s3cret", days: 14, graceMinutes: 15,
});

const guard: Guard = {
  workflowId: 7, repo: "acme/<b>shop</b>" as Guard["repo"], path: ".github/workflows/n.yml", name: "Nightly", defaultBranch: "main",
  crons: [{ expr: "0 0 * * *", timezone: "UTC" }], graceMinutes: 15, lateRun: "allow", inputs: { web: "true" }, activeFrom: new Date(0), problem: null,
};
const slotAt = new Date("2026-12-01T00:00:00Z");
const row: SlotRow = {
  workflowId: 7, slotAt, nextSlotAt: new Date("2026-12-02T00:00:00Z"), state: "dispatching", decidedAt: slotAt,
  runId: null, runUrl: null, runAt: null, conclusion: null, lateRunId: null, lateRunAt: null, error: null,
};

before(() => new Promise<void>((done) => web.listen(0, "127.0.0.1", done)));
after(() => { web.close(); store.close(); });

function send(method: string, path: string, headers: Record<string, string>, body = ""): Promise<{ status: number; location: string | undefined; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: (web.address() as AddressInfo).port, method, path, headers: { authorization: `Basic ${btoa("me:s3cret")}`, ...headers } }, async (res) => {
      let text = "";
      for await (const chunk of res) text += chunk;
      resolve({ status: res.statusCode!, location: res.headers.location, text });
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("a slot can be claimed once, whatever the claim says", () => {
  store.saveGuard(guard);
  assert.equal(store.claimSlot(row), true);
  assert.equal(store.claimSlot({ ...row, state: "github" }), false);
  assert.deepEqual(store.getSlot(7, slotAt), row);
});

test("guards survive a round trip and take their slots with them when removed", () => {
  store.saveGuard({ ...guard, graceMinutes: 30 });
  assert.deepEqual(store.getGuard(7), { ...guard, graceMinutes: 30 });
  store.removeGuard(7);
  assert.equal(store.getSlot(7, slotAt), null);
});

test("refuses unknown hosts, other sites and wrong passwords", async () => {
  assert.equal((await send("GET", "/", { host: "evil.example" })).status, 421);
  assert.equal((await send("POST", "/guards/7/remove", { "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await send("POST", "/guards/7/remove", {})).status, 403);
  assert.equal((await send("GET", "/", { authorization: `Basic ${btoa("me:nope")}` })).status, 401);
});

test("escapes what it shows and lets the owner stop covering a workflow", async () => {
  store.saveGuard(guard);
  const home = await send("GET", "/", {});
  assert.match(home.text, /acme\/&#60;b&#62;shop/);
  assert.doesNotMatch(home.text, /<b>shop/);
  const removed = await send("POST", "/guards/7/remove", { "sec-fetch-site": "same-origin" });
  assert.deepEqual([removed.status, removed.location], [303, "/"]);
  assert.deepEqual(store.listGuards(), []);
});

test("rejects a form with an impossible wait before asking GitHub anything", async () => {
  const reply = await send("POST", "/guards", { "sec-fetch-site": "same-origin" }, "repo=a/b&workflowId=1&graceMinutes=0&lateRun=allow");
  assert.equal(reply.status, 400);
  assert.match(reply.text, /1 to 1440/);
});

test("audits a public repository", live, async () => {
  const reply = await send("GET", "/audit?repo=https://github.com/CoderLine/alphaTab", {});
  assert.equal(reply.status, 200);
  assert.match(reply.text, /publish\.yml/);
  assert.match(reply.text, /This file checks which event started it/);
});

test("says so when a repository does not exist", live, async () => {
  assert.equal((await send("GET", "/audit?repo=CoderLine/no-such-repo-here", {})).status, 404);
});
