import { test } from "node:test";
import assert from "node:assert/strict";
import { MARKER, emptyLedger, encodeLedger, prune, readLedger, reserve, transition, usage } from "../src/ledger.mjs";
import { inferenceGaps } from "../src/policy.mjs";
import { policy, rawPolicy } from "./fixtures.mjs";
import { parsePolicy } from "../src/policy.mjs";

const H = (c) => c.repeat(40);
const limits = { repairPerPr: 2, reviewPerPr: 4, syncPerHead: 1, dailyModelTasks: 3 };
const task = (kind, root = 7, head = H("a")) => ({ kind, root, target: root, head, base: H("b"), rootHead: head, transport: "openai-compatible", model: "openai/gpt-6-luna" });
const NOW = "2026-11-07T10:00:00.000Z";

test("reservations persist, block duplicates, and are never refunded", () => {
  let l = emptyLedger();
  const a = reserve(l, task("repair"), limits, NOW);
  l = a.ledger;
  assert.match(reserve(l, task("repair"), limits, NOW).reason, /still reserved/, "no duplicate dispatch while one is open");
  l = transition(l, a.entry.nonce, "failed", { note: "candidate failed" });
  const b = reserve(l, task("repair", 7, H("c")), limits, NOW);
  l = transition(b.ledger, b.entry.nonce, "expired");
  const c = reserve(l, task("repair", 7, H("d")), limits, NOW);
  assert.equal(c.exhausted, true, "failed and expired attempts stay consumed");
  assert.match(c.reason, /repair budget exhausted \(2\/2\)/);
});

test("budgets survive a provider or model change", () => {
  let l = emptyLedger();
  const a = reserve(l, task("repair"), limits, NOW);
  l = transition(a.ledger, a.entry.nonce, "failed");
  const b = reserve(l, { ...task("repair", 7, H("c")), transport: "openai-compatible", model: "other/model" }, limits, NOW);
  l = transition(b.ledger, b.entry.nonce, "failed");
  assert.equal(usage(l, 7, NOW).repair, 2);
  assert.equal(reserve(l, { ...task("repair", 7, H("e")), transport: "openai-compatible" }, limits, NOW).exhausted, true);
});

test("legacy controller attempts count toward the budget", () => {
  const l = { ...emptyLedger(), legacy: { 7: 2 } };
  assert.equal(reserve(l, task("repair"), limits, NOW).exhausted, true);
  assert.ok(reserve(l, task("repair", 8), limits, NOW).entry);
});

test("daily model limit and per-head sync limit", () => {
  let l = emptyLedger();
  for (const root of [1, 2, 3]) {
    const r = reserve(l, task("review", root), limits, NOW);
    l = transition(transition(r.ledger, r.entry.nonce, "publishing"), r.entry.nonce, "published");
  }
  assert.equal(reserve(l, task("repair", 4), limits, NOW).daily, true);
  assert.ok(reserve(l, task("sync", 4), limits, NOW).entry, "trusted sync is not model work");
  const s = reserve(l, task("sync", 4), limits, NOW);
  const after = transition(transition(s.ledger, s.entry.nonce, "publishing"), s.entry.nonce, "published");
  assert.equal(reserve(after, task("sync", 4), limits, NOW).exhausted, true);
});

test("ledger is trusted only from the controller bot and round-trips", () => {
  const l = reserve(emptyLedger(), task("review"), limits, NOW).ledger;
  const body = encodeLedger(l);
  assert.deepEqual(readLedger([{ id: 1, body, user: { id: 42 } }], 42).ledger, l);
  assert.throws(() => readLedger([{ id: 1, body, user: { id: 43 } }], 42), /not written by the controller App/);
  assert.throws(() => readLedger([{ id: 1, body, user: { id: 42 } }, { id: 2, body, user: { id: 42 } }], 42), /several ledgers/);
  assert.throws(() => readLedger([{ id: 1, body: `${MARKER}\n{"version":2}`, user: { id: 42 } }], 42));
});

test("illegal transitions are refused", () => {
  const r = reserve(emptyLedger(), task("repair"), limits, NOW);
  const failed = transition(r.ledger, r.entry.nonce, "failed");
  assert.throws(() => transition(failed, r.entry.nonce, "published"), /cannot move from failed/);
});

test("the 61st model task in 30 days is refused and older entries do not count", () => {
  const lim = { ...limits, dailyModelTasks: 500, monthlyModelTasks: 60 };
  const now = "2026-11-07T10:00:00.000Z";
  let l = emptyLedger();
  const settle = (r) => transition(transition(r.ledger, r.entry.nonce, "publishing"), r.entry.nonce, "published");
  // Old relative to the in-window reservations, not only relative to the refusal.
  const recentAt = new Date(Date.parse(now) - 10 * 86400000).toISOString();
  const oldAt = new Date(Date.parse(recentAt) - 31 * 86400000).toISOString();
  for (let i = 0; i < 5; i++) l = settle(reserve(l, task("repair", 900 + i), lim, oldAt));
  for (let i = 0; i < 60; i++) {
    const r = reserve(l, task(i % 2 ? "review" : "repair", i + 1), lim, recentAt);
    assert.ok(r.entry, `task ${i + 1} is inside the monthly budget`);
    l = settle(r);
  }
  const body = encodeLedger(l);
  assert.ok(Buffer.byteLength(body) <= 60000, `ledger is ${Buffer.byteLength(body)} bytes, over the 60 KB cap`);
  const refused = reserve(l, task("repair", 80), lim, now);
  assert.equal(refused.entry, undefined);
  assert.equal(refused.exhausted, true);
  const resumes = new Date(Date.parse(recentAt) + 30 * 86400000).toISOString().slice(0, 10);
  assert.equal(refused.reason, `monthly model budget used; resumes ${resumes}`);
  assert.equal(l.entries.length, 65, "a refused reservation is not stored");
  assert.ok(reserve(l, task("sync", 80), lim, now).entry, "trusted sync is not a model task");
  const aged = { ...emptyLedger(), entries: l.entries.filter((e) => e.createdAt === oldAt) };
  assert.ok(reserve(aged, task("review", 1), lim, now).entry, "entries older than 30 days do not count");
});

test("monthlyModelTasks defaults to 60 and must be an integer from 1 to 500", () => {
  assert.equal(parsePolicy(rawPolicy()).repair.limits.monthlyModelTasks, 60);
  const set = (n) => parsePolicy({ ...rawPolicy(), repair: { ...rawPolicy().repair, limits: { monthlyModelTasks: n } } });
  assert.equal(set(1).repair.limits.monthlyModelTasks, 1);
  assert.equal(set(500).repair.limits.monthlyModelTasks, 500);
  assert.throws(() => set(0), /monthlyModelTasks/);
  assert.throws(() => set(501), /monthlyModelTasks/);
  assert.throws(() => set(1.5), /monthlyModelTasks/);
});

test("prune keeps open pull requests' budgets", () => {
  let l = emptyLedger();
  for (const root of [1, 2]) {
    const r = reserve(l, task("repair", root), limits, "2026-01-01T00:00:00.000Z");
    l = transition(r.ledger, r.entry.nonce, "failed");
  }
  const p = prune({ ...l, legacy: { 1: 1, 2: 1 } }, new Set([1]), NOW);
  assert.deepEqual(p.entries.map((e) => e.root), [1]);
  assert.deepEqual(p.legacy, { 1: 1 });
});

test("missing model, credential, or budget pauses paid work", () => {
  assert.deepEqual(inferenceGaps(policy(), { credentialReady: true }), []);
  const bare = parsePolicy({ ...rawPolicy(), inference: { transport: "openai-compatible" } });
  const gaps = inferenceGaps(bare, { credentialReady: false });
  for (const g of ["model", "budget", "endpoint", "credential"]) assert.ok(gaps.some((x) => x.includes(g)), g);
});

test("docker_compose is an eligibility ecosystem, all or non-major", () => {
  const set = (kind) => parsePolicy({ ...rawPolicy(), eligibility: { updates: { docker_compose: kind } } });
  assert.equal(set("all").eligibility.updates.docker_compose, "all");
  assert.equal(set("non-major").eligibility.updates.docker_compose, "non-major");
  assert.throws(() => set("majors"), /docker_compose must be all or non-major/);
  assert.throws(() => parsePolicy({ ...rawPolicy(), eligibility: { updates: { "docker-compose": "all" } } }), /docker-compose is not a Dependabot ecosystem/);
});

test("policy rejects human authors, unknown keys, and credential-looking validation env", () => {
  assert.throws(() => parsePolicy({ ...rawPolicy(), eligibility: { authors: ["NoahJenkins"], updates: { npm_and_yarn: "all" } } }), /only bot accounts/);
  assert.throws(() => parsePolicy({ ...rawPolicy(), surprise: 1 }), /not a known key/);
  assert.throws(() => parsePolicy({ ...rawPolicy(), validation: { ...rawPolicy().validation, env: { NPM_TOKEN: "x" } } }), /non-credential/);
  assert.throws(() => parsePolicy({ ...rawPolicy(), validation: { ...rawPolicy().validation, image: "node:24" } }), /digest-pinned/);
  assert.throws(() => parsePolicy({ ...rawPolicy(), review: { agentLogins: ["someone"] } }), /human threads/);
});

test("deployment interlocks accept real GitHub account ids", () => {
  const p = parsePolicy({ ...rawPolicy(), merge: { production: { kind: "deployments", environment: "production", creatorId: 41898282 } } });
  assert.equal(p.merge.production.creatorId, 41898282);
});

test("repair and review may use different models; Copilot is no longer a transport", () => {
  const split = parsePolicy(rawPolicy());
  assert.deepEqual(split.inference.model, { repair: "openai/gpt-6-luna", review: "deepseek/deepseek-v4-flash" });
  const one = parsePolicy({ ...rawPolicy(), inference: { ...rawPolicy().inference, model: "openai/gpt-6-luna" } });
  assert.deepEqual(one.inference.model, { repair: "openai/gpt-6-luna", review: "openai/gpt-6-luna" });
  assert.throws(() => parsePolicy({ ...rawPolicy(), inference: { ...rawPolicy().inference, model: { repair: "a/b" } } }), /repair, review/);
  assert.throws(() => parsePolicy({ ...rawPolicy(), inference: { ...rawPolicy().inference, transport: "copilot-cli" } }), /transport must be/);
  assert.throws(() => parsePolicy({ ...rawPolicy(), inference: { ...rawPolicy().inference, copilot: {} } }), /not a known key/);
});

// Metriks #195: a Dell runner-image pin, not the update, failed CI.
test("environment checks name exact required checks and steps with a reason", () => {
  const ec = (list) => ({ ...rawPolicy(), ci: { ...rawPolicy().ci, environmentChecks: list } });
  const one = { check: "browser e2e", step: "verify preinstalled browser version", reason: "the Dell runner image pins Playwright; rebuild it in homelab first" };
  assert.deepEqual(parsePolicy(ec([one])).ci.environmentChecks, [one]);
  assert.deepEqual(parsePolicy(rawPolicy()).ci.environmentChecks, []);
  assert.throws(() => parsePolicy(ec([{ ...one, check: "lint" }])), /required check/);
  assert.throws(() => parsePolicy(ec([{ ...one, reason: "" }])), /environmentChecks\[0\]/);
  assert.throws(() => parsePolicy(ec([{ check: one.check, step: one.step }])), /environmentChecks\[0\]/);
  assert.throws(() => parsePolicy(ec([{ ...one, extra: 1 }])), /not a known key/);
  assert.throws(() => parsePolicy(ec([one, { ...one }])), /duplicate/);
  assert.throws(() => parsePolicy(ec({})), /must be an array/);
  assert.throws(() => parsePolicy(ec([{ ...one, reason: "rebuild it\nnow" }])), /control characters/);
  assert.throws(() => parsePolicy(ec([{ ...one, step: "verify\u0007" }])), /control characters/);
  assert.throws(() => parsePolicy(ec([{ ...one, reason: "ask @NoahJenkins" }])), /mention/);
  assert.throws(() => parsePolicy(ec([{ ...one, reason: "x".repeat(300) }])), /environmentChecks\[0\]/);
  assert.equal(parsePolicy(ec([{ ...one, step: "Run actions/checkout@v4" }])).ci.environmentChecks[0].step, "Run actions/checkout@v4", "step names may contain @");
});
