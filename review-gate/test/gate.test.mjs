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
  assert.ok(TIMING.fastPoll >= 15000 && TIMING.fastUntil <= 6 * 60000, "fast polling is bounded");
});

test("poll schedule: first check at 90 s, fast until 6 min, then once a minute", async () => {
  const { TIMING, pollDelay } = await import("../src/gate.mjs");
  assert.equal(pollDelay(0), TIMING.firstPoll);
  assert.equal(pollDelay(30000), TIMING.firstPoll - 30000);
  assert.equal(pollDelay(TIMING.firstPoll), TIMING.fastPoll);
  assert.equal(pollDelay(TIMING.fastUntil - 1), TIMING.fastPoll);
  assert.equal(pollDelay(TIMING.fastUntil), TIMING.poll);
  // Request rounds over the whole Codex window stay within 2x the old fixed schedule.
  let elapsed = 0, rounds = 0;
  while (elapsed < TIMING.codex) { elapsed += pollDelay(elapsed); rounds += 1; }
  assert.ok(rounds <= 2 * Math.ceil(TIMING.codex / 60000), `rounds=${rounds}`);
  assert.ok(TIMING.deadline < 40 * 60000, "the caller job timeout is 40 minutes");
});

const APP = "my-factory";
const factoryGate = async ({ author = `${APP}[bot]`, type = "Bot", labels = [], reviews = [], policy = { factory_app: APP }, additions = 100, filename = "src/a.js", rounds = [] } = {}) => {
  const { runGate } = await import("../src/gate.mjs");
  const { renderState } = await import("../src/state.mjs");
  const statuses = [];
  const pr = { number: 1, state: "open", draft: false, title: "t", body: "", labels: labels.map((name) => ({ name })), user: { login: author, type }, head: { sha: HEAD, ref: "b", repo: { full_name: "o/r" } }, base: { sha: "base" } };
  await runGate({
    repo: "o/r", owner: "o", dryRun: true, log: () => {}, policyPath: ".github/review-policy.json",
    gh: {
      get: async (path) => (path.includes("/contents/.github/review-policy.json") ? { content: Buffer.from(JSON.stringify(policy)).toString("base64") } : pr),
      paginate: async (path) => (path.endsWith("/files") ? [{ filename, additions, deletions: 0 }] : path.endsWith("/reviews") ? reviews : rounds.length ? [{ id: 5, user: { type: "Bot" }, body: renderState({ rounds, sweep: {}, escalated: {} }) }] : []),
      post: async (path, body) => (path.includes("/statuses/") && statuses.push([path.split("/").at(-1), body.state, body.description]), { id: 1 }),
      patch: async () => ({}),
    },
  }, 1);
  return statuses;
};
const signOff = { user: { login: `${APP}[bot]`, type: "Bot" }, commit_id: HEAD, body: "<!-- factory-sign-off -->\nok" };

test("a factory pull request passes on the factory's sign-off for its head commit, without Codex", async () => {
  assert.deepEqual(await factoryGate({ reviews: [signOff] }), [[HEAD, "success", "Signed off by the factory's reviewers"]]);
  assert.deepEqual((await factoryGate({ reviews: [signOff], filename: ".github/workflows/ci.yml" })).at(-1)[1], "success");
});

test("without a valid sign-off it waits, and never asks Codex", async () => {
  const waiting = [[HEAD, "pending", "Waiting for the factory's sign-off"]];
  for (const bad of [
    [],
    [{ ...signOff, commit_id: "0".repeat(40) }],
    [{ ...signOff, body: "ok <!-- factory-sign-off -->" }],
    [{ ...signOff, user: { login: "someone", type: "User" } }],
    [{ ...signOff, user: { login: "chatgpt-codex-connector[bot]", type: "Bot" } }],
    [{ ...signOff, user: { login: APP, type: "User" } }],
  ]) assert.deepEqual(await factoryGate({ reviews: bad }), waiting);
});

test("a sign-off counts only on the factory's own pull requests, and only when the policy names the App", async () => {
  const usual = (statuses) => assert.match(statuses[0][2], /waiting for Codex/);
  usual(await factoryGate({ reviews: [signOff], author: "someone", type: "User" }));
  usual(await factoryGate({ reviews: [signOff], author: "other[bot]" }));
  usual(await factoryGate({ reviews: [signOff], policy: {} }));
  usual(await factoryGate({ reviews: [signOff], policy: { factory_app: "" } }));
  usual(await factoryGate({ reviews: [signOff], labels: ["needs-review"] }));
});

test("what a requested review found on the same commit outranks the sign-off", async () => {
  const round = { sha: HEAD, tier: "review", reviewer: "codex", result: "findings", detail: "d", at: "2026-01-01T00:00:00Z" };
  assert.match((await factoryGate({ reviews: [signOff], rounds: [round] }))[0][2], /waiting for Codex/);
  assert.equal((await factoryGate({ reviews: [signOff], rounds: [{ ...round, sha: "0".repeat(40) }] }))[0][1], "success");
  assert.equal((await factoryGate({ reviews: [signOff], rounds: [round, { ...round, result: "pass" }] }))[0][1], "success");
});

test("a small factory change still passes at once", async () => {
  assert.match((await factoryGate({ additions: 2 }))[0][2], /^Skipped/);
});

test("the sweep restarts the gate only for a sign-off that it missed", async () => {
  const { runSweep, sweepAction } = await import("../src/sweep.mjs");
  const old = "2026-01-01T00:00:00Z";
  assert.equal(sweepAction({ pr: { updated_at: old }, gateStatus: { state: "pending", updated_at: old, description: "Review: waiting for Codex" }, now: Date.parse("2026-01-02") }), "stalled");
  const sweep = async (reviews) => {
    const pr = { number: 1, draft: false, updated_at: old, user: { login: `${APP}[bot]`, type: "Bot" }, head: { sha: HEAD, repo: { full_name: "o/r" } }, base: { repo: { default_branch: "main" } } };
    const posts = [];
    await runSweep({
      repo: "o/r", owner: "o", log: () => {}, workflowFile: "review-gate.yml",
      gh: {
        get: async (path) => (path.includes("/status") ? { statuses: [{ context: "review-gate", state: "pending", updated_at: old, description: "Waiting for the factory's sign-off" }] } : pr),
        paginate: async (path) => (path.includes("state=open") ? [pr] : path.endsWith("/reviews") ? reviews : []),
        post: async (path) => (posts.push(path), { id: 1 }),
      },
    });
    return posts;
  };
  assert.deepEqual(await sweep([]), []);
  assert.deepEqual(await sweep([{ ...signOff, commit_id: "0".repeat(40) }]), []);
  assert.ok((await sweep([signOff])).some((path) => path.endsWith("/dispatches")));
});
