import test from "node:test";
import assert from "node:assert/strict";
import { waitForCodex } from "../src/gate.mjs";

const HEAD = "4f1abb745bfbd0aba733f269a46c8f131465bf9e";
const denied = (status) => {
  const err = new Error(`POST -> ${status}`);
  err.status = status;
  return err;
};
const ctx = (post) => ({
  repo: "o/r",
  log: () => {},
  gh: { paginate: async () => [] },
  triggerGh: { post },
});

test("a trigger token without repository access hands off to the backup review", async () => {
  const v = await waitForCodex(ctx(async () => { throw denied(403); }), 1, HEAD);
  assert.deepEqual(v, { done: true, kind: "error", reason: "cannot request Codex (HTTP 403)" });
});

test("other request errors still fail the run", async () => {
  await assert.rejects(waitForCodex(ctx(async () => { throw denied(422); }), 1, HEAD), /422/);
});

test("timing budget: Codex plus backup plus margin fit inside the deadline", async () => {
  const { TIMING } = await import("../src/gate.mjs");
  assert.ok(TIMING.codex + TIMING.backup + TIMING.margin <= TIMING.deadline);
  assert.ok(TIMING.poll >= 45000, "after the fast window, polling stays at one round per minute or slower");
  assert.ok(TIMING.fastPoll >= 5000 && TIMING.fastUntil <= 6 * 60000, "fast polling is bounded");
});

test("poll schedule: first check at 30 s, fast until 6 min, then once a minute", async () => {
  const { TIMING, pollDelay } = await import("../src/gate.mjs");
  assert.equal(pollDelay(0), 30000);
  assert.equal(pollDelay(10000), 20000);
  assert.equal(pollDelay(30000), 5000);
  assert.equal(pollDelay(6 * 60000 - 1), 5000);
  assert.equal(pollDelay(6 * 60000), 60000);
  // Request rounds over the whole Codex window stay bounded.
  let elapsed = 0, rounds = 0;
  while (elapsed < TIMING.codex) { elapsed += pollDelay(elapsed); rounds += 1; }
  assert.ok(rounds <= 85, `rounds=${rounds}`);
  assert.ok(TIMING.deadline < 40 * 60000, "the caller job timeout is 40 minutes");
});

// Runs waitForCodex on a fake clock. `timeline` lists Codex comments: `at` is
// the second they appear, relative to the first request, and `id` orders them.
// Requests get IDs 100, 200, ... The runner's clock is `skew` s off.
async function replay(t, timeline, skew = 0) {
  const asked = Date.parse("2026-01-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: asked + skew * 1000 });
  const elapsed = () => Date.now() - asked - skew * 1000;
  const iso = (s) => new Date(asked + s * 1000).toISOString();
  const requests = [];
  const fake = {
    ...ctx(async () => ({ id: requests.push(elapsed() / 1000) * 100 })),
    gh: {
      get: async (path) => (path.endsWith("/reactions") ? [] : { state: "open", head: { sha: HEAD } }),
      paginate: async (path) => {
        if (path.includes("/reviews")) return [];
        const since = Date.parse(new URL(path, "http://x").searchParams.get("since") ?? 0);
        return timeline
          .filter((c) => c.at * 1000 <= elapsed() && asked + c.at * 1000 >= since)
          .map((c) => ({ id: c.id, user: { login: "chatgpt-codex-connector[bot]" }, body: c.body, created_at: iso(c.at), updated_at: iso(c.at) }));
      },
    },
  };
  let verdict;
  const run = waitForCodex(fake, 1, HEAD).then((v) => { verdict = v; });
  for (let i = 0; i < 1300 && !verdict; i++) {
    await new Promise((r) => setImmediate(r));
    if (!verdict) t.mock.timers.tick(1000);
  }
  await run;
  return { verdict, requests, seconds: Math.round(elapsed() / 1000) };
}
const CLEAN = `Codex Review: Didn't find any major issues.\n\n**Reviewed commit:** \`${HEAD.slice(0, 10)}\``;
const ERROR = "Something went wrong. Try again later.";
const PASS = { done: true, kind: "pass", via: "receipt" };

for (const [at, skew] of [[-5, 0], [-5, 8], [-5, -8], [0, 0]]) {
  test(`an error from before the request is not its result (posted at ${at} s, runner clock ${skew} s off)`, async (t) => {
    const { verdict, seconds } = await replay(t, [{ id: 99, at, body: ERROR }, { id: 101, at: 70, body: CLEAN }], skew);
    assert.deepEqual(verdict, PASS);
    assert.ok(seconds >= 70 && seconds <= 76, `noticed at ${seconds} s`);
  });
}

test("an error from before the second request does not end its wait", async (t) => {
  // First run finds when the second request is sent; Codex stays silent.
  const { requests } = await replay(t, [{ id: 101, at: 10000, body: ERROR }]);
  const reask = requests[1]; // sent right after a check, which the late error misses
  t.mock.timers.reset();
  const { verdict } = await replay(t, [{ id: 199, at: reask + 0.5, body: ERROR }, { id: 201, at: reask + 60, body: CLEAN }]);
  assert.deepEqual(verdict, PASS);
});

test("an error after the request still ends the wait", async (t) => {
  const { verdict } = await replay(t, [{ id: 101, at: 20, body: ERROR }]);
  assert.deepEqual(verdict, { done: true, kind: "error", reason: "Codex reported an error" });
});

test("an error from before the request does not count as Codex answering it", async (t) => {
  const { requests } = await replay(t, [{ id: 99, at: -5, body: ERROR }]);
  assert.equal(requests.length, 2, "Codex is asked once more");
});
