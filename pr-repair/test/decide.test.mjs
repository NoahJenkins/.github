import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { conclusionFor, decide } from "../src/decide.mjs";
import { dependabotRebases, ecosystemOf, originalEligibility, replacementEligibility, updateKind } from "../src/eligibility.mjs";
import { parsePolicy } from "../src/policy.mjs";
import { policy } from "./fixtures.mjs";

const H = (c) => c.repeat(40);
const pr = (n, head, extra = {}) => ({ number: n, head: { sha: head, ref: `dependabot/docker/x-${n}` }, mergeable_state: "clean", auto_merge: null, ...extra });
const green = { state: "success", failed: [], missing: [] };
const red = { state: "failure", failed: ["verify"], missing: [] };
const use = (o = {}) => ({ repair: 0, review: 0, todayModel: 0, syncFor: () => 0, ...o });

function snap(overrides = {}) {
  const p = overrides.policy ?? policy();
  return {
    policy: p,
    enabled: true,
    exclusiveActive: false,
    inferenceGaps: [],
    productionHealthy: true,
    productionReason: "Merges paused: release failed.",
    strict: true,
    botLogin: "pr-repair-app[bot]",
    baseSha: H("b"),
    limits: p.repair.limits,
    usage: use(),
    original: { pr: pr(167, H("1")), eligibility: { eligible: true }, moves: [], ci: green },
    replacement: null,
    marks: {},
    targetHead: H("1"),
    ...overrides,
  };
}

const replacement = (o = {}) => ({
  pr: pr(200, H("2"), { head: { sha: H("2"), ref: "pr-repair/167" } }),
  eligibility: { eligible: true },
  provenance: { root: 167, rootHead: H("1") },
  ci: green,
  review: { verdict: "pass", head: H("2"), base: H("b") },
  codex: "pass",
  threads: { obsolete: 0, blocking: 0 },
  approved: false,
  merged: false,
  ...o,
});

test("disabled and duplicate-controller states never act", () => {
  assert.equal(decide(snap({ enabled: false })).state, "disabled");
  const d = decide(snap({ exclusiveActive: true }));
  assert.equal(d.state, "missing-configuration");
  assert.equal(d.action, "none");
});

test("ineligible updates are reported, not touched", () => {
  const d = decide(snap({ original: { ...snap().original, eligibility: { eligible: false, reason: "major npm updates stay with a maintainer" } } }));
  assert.deepEqual([d.state, d.action], ["unsupported-scope", "none"]);
});

test("runtime sync runs before any model work, once per head", () => {
  const s = snap({ original: { ...snap().original, ci: red, syncNeeded: true, moves: [{ image: "oven/bun", from: { tag: "1.4.0-slim" }, to: { tag: "1.4.4-slim" } }] } });
  assert.equal(decide(s).action, "sync");
  assert.equal(decide({ ...s, usage: use({ syncFor: () => 1 }) }).state, "exhausted");
});

test("a failure is re-run once before any paid repair (ark canary: stale infrastructure timeout)", () => {
  const s = snap({ original: { ...snap().original, ci: red } });
  assert.deepEqual([decide(s).state, decide(s).action], ["waiting-ci", "rerun-ci"]);
  assert.equal(decide({ ...s, marks: { rerun: true } }).action, "repair", "a reproduced failure gets its repair");
});

test("failed CI reserves a bounded repair, then exhausts", () => {
  const s = snap({ marks: { rerun: true }, original: { ...snap().original, ci: red } });
  assert.deepEqual([decide(s).state, decide(s).action], ["repairing", "repair"]);
  const done = decide({ ...s, usage: use({ repair: 2 }) });
  assert.deepEqual([done.state, done.action], ["exhausted", "none"]);
  assert.equal(conclusionFor(done.state), "action_required");
});

test("missing configuration pauses repair before any reservation", () => {
  const d = decide(snap({ marks: { rerun: true }, original: { ...snap().original, ci: red }, inferenceGaps: ["inference.model is not set"] }));
  assert.deepEqual([d.state, d.action], ["missing-configuration", "none"]);
  assert.match(d.detail, /inference\.model is not set/);
});

test("pending and interrupted CI wait or retry once", () => {
  assert.equal(decide(snap({ original: { ...snap().original, ci: { state: "pending", failed: [], missing: ["verify"] } } })).state, "waiting-ci");
  const s = snap({ original: { ...snap().original, ci: { state: "interrupted", failed: [], missing: [] } } });
  assert.equal(decide(s).action, "rerun-ci");
  assert.equal(decide({ ...s, marks: { rerun: true } }).state, "needs-human");
});

test("conflicts ask the update bot to rebase once, and only with an account it obeys", () => {
  const s = snap({ canAskRebase: true, original: { ...snap().original, pr: pr(167, H("1"), { mergeable_state: "dirty" }) } });
  assert.equal(decide(s).action, "request-rebase");
  assert.deepEqual([decide({ ...s, marks: { rebase: true } }).state, decide({ ...s, marks: { rebase: true } }).action], ["conflict", "none"]);
  // ark canary: Dependabot ignores "@dependabot rebase" from an App ("only users with push access").
  const app = decide({ ...s, canAskRebase: false, autoRebase: true });
  assert.deepEqual([app.state, app.action], ["conflict", "none"]);
  assert.match(app.detail, /Dependabot rebases conflicting updates on its own/);
});

test("a conflict where Dependabot's rebase-strategy is disabled goes to a maintainer", () => {
  // RooferChat #119: rebase-strategy "disabled", so the conflict never clears on its own.
  const s = snap({ canAskRebase: false, autoRebase: false, original: { ...snap().original, pr: pr(119, H("1"), { mergeable_state: "dirty" }) } });
  const d = decide(s);
  assert.deepEqual([d.state, d.action], ["needs-human", "none"]);
  assert.match(d.detail, /rebase-strategy/);
  assert.match(d.detail, /@dependabot rebase/);
  assert.doesNotMatch(d.detail, /on its own/);
  // An unreadable configuration claims neither.
  const unknown = decide({ ...s, autoRebase: null });
  assert.equal(unknown.state, "conflict");
  assert.doesNotMatch(unknown.detail, /rebases conflicting updates on its own;/);
  assert.match(unknown.detail, /@dependabot rebase/);
  // An approver token still asks, whatever the strategy.
  assert.equal(decide({ ...s, canAskRebase: true }).action, "request-rebase");
});

test("dependabotRebases reads rebase-strategy for the update's ecosystem", () => {
  const config = [
    "version: 2",
    "updates:",
    '  - package-ecosystem: "npm" # app',
    '    directory: "/"',
    '    rebase-strategy: "disabled"',
    "    groups:",
    "      all:",
    "        rebase-strategy: auto",
    "  - package-ecosystem: github-actions",
    "    directory: /",
    "  - package-ecosystem: gomod",
    "    directory: /a",
    "    rebase-strategy: disabled",
    "  - package-ecosystem: gomod",
    "    directory: /b",
    "",
  ].join("\n");
  assert.equal(dependabotRebases(config, "dependabot/npm_and_yarn/clerk-abc123"), false);
  assert.equal(dependabotRebases(config, "dependabot/github_actions/actions/checkout-5"), true);
  // Entries disagree; the directory is not recoverable from every branch name.
  assert.equal(dependabotRebases(config, "dependabot/go_modules/x-1"), null);
  assert.equal(dependabotRebases(config, "dependabot/docker/node-26"), null);
  assert.equal(dependabotRebases(null, "dependabot/npm_and_yarn/x-1"), null);
  assert.equal(dependabotRebases(config, "renovate/x"), null);
  // homelab: package-ecosystem docker-compose, branch dependabot/docker_compose/…
  const compose = "version: 2\nupdates:\n  - package-ecosystem: docker-compose\n    directories:\n      - /services/dns-pi/adguard\n    rebase-strategy: disabled\n";
  const branch = "dependabot/docker_compose/services/dns-pi/adguard/adguard/adguardhome-v1.0.0";
  assert.equal(ecosystemOf(branch), "docker_compose");
  assert.equal(dependabotRebases(compose, branch), false);
  assert.equal(dependabotRebases(compose, "dependabot/docker/services/x/node-26"), null);
});

test("a behind original is evaluated, not re-requested every run", () => {
  const behind = { ...snap().original, pr: pr(180, H("1"), { mergeable_state: "behind" }), ci: red };
  // Without an account Dependabot obeys, the failing head still gets its bounded repair.
  assert.equal(decide(snap({ original: behind, marks: { rerun: true } })).action, "repair");
  // Where pr-repair merges originals and can ask, it asks once per head, then waits.
  const asks = snap({ canAskRebase: true, original: { ...behind, ci: green } });
  assert.equal(decide(asks).action, "request-rebase");
  assert.notEqual(decide({ ...asks, marks: { rebase: true } }).action, "request-rebase");
  // A replacement refreshes its own branch once per head.
  const r = replacement({ pr: { ...replacement().pr, mergeable_state: "behind" } });
  assert.equal(decide(snap({ replacement: r, targetHead: H("2") })).action, "refresh");
  assert.notEqual(decide(snap({ replacement: r, targetHead: H("2"), marks: { refresh: true } })).action, "refresh");
});

test("a green original follows the repository's existing merge path unless policy grants it", () => {
  const p = policy((r) => ({ ...r, merge: { ...r.merge, originals: false } }));
  assert.equal(decide(snap({ policy: p, limits: p.repair.limits })).state, "waiting-merge-path");
  // Codex off: a granted original still merges. Production still pauses that merge.
  const off = policy((r) => ({ ...r, review: { ...r.review, requireCodex: false } }));
  assert.equal(decide(snap({ policy: off, limits: off.repair.limits })).action, "merge");
  assert.equal(decide(snap({ policy: off, limits: off.repair.limits, productionHealthy: false })).state, "production-paused");
  assert.equal(decide(snap({ productionHealthy: false })).state, "production-paused");
});

test("merge.originals and review.originals of major follow semver kind", () => {
  const p = policy((r) => ({ ...r, merge: { ...r.merge, originals: "major" }, review: { ...r.review, originals: "major" } }));
  assert.equal(p.merge.originals, "major");
  assert.equal(p.review.originals, "major");
  const major = { ...snap().original, eligibility: { eligible: true, kind: "major" } };
  const minor = { ...snap().original, eligibility: { eligible: true, kind: "non-major" } };
  const base = { policy: p, limits: p.repair.limits };
  // A green minor stays with the repository's existing workflow, and is not reviewed.
  const minorDecision = decide(snap({ ...base, original: minor }));
  assert.deepEqual([minorDecision.state, minorDecision.action], ["waiting-merge-path", "none"]);
  const behindMinor = { ...minor, pr: pr(14, H("1"), { mergeable_state: "behind" }) };
  assert.notEqual(decide(snap({ ...base, original: behindMinor })).action, "refresh");
  // A green major is reviewed once, then merged. A failing review does not merge.
  const needsReview = decide(snap({ ...base, original: major }));
  assert.deepEqual([needsReview.state, needsReview.action], ["reviewing", "review"]);
  const failed = { ...major, review: { verdict: "fail", head: H("1"), base: H("b") } };
  assert.equal(decide(snap({ ...base, original: failed })).action, "review");
  const passed = { ...major, review: { verdict: "pass", head: H("1"), base: H("b") } };
  // requireCodex is on: the passing review does not merge until Codex passes on this head.
  const awaiting = decide(snap({ ...base, original: passed }));
  assert.notEqual(awaiting.state, "queued-merge");
  assert.deepEqual([awaiting.state, awaiting.action], ["waiting-review", "request-codex"]);
  const signed = { ...passed, codex: "pass" };
  const merged = decide(snap({ ...base, original: signed }));
  assert.deepEqual([merged.state, merged.action], ["queued-merge", "merge"]);
  // true and false are unchanged. Any other string is rejected.
  assert.equal(policy((r) => ({ ...r, merge: { ...r.merge, originals: true } })).merge.originals, true);
  assert.equal(policy((r) => ({ ...r, merge: { ...r.merge, originals: false } })).merge.originals, false);
  assert.equal(policy((r) => ({ ...r, review: { ...r.review, originals: false } })).review.originals, false);
  for (const bad of ["minor", "all", "non-major", "Major", ""]) {
    assert.throws(() => policy((r) => ({ ...r, merge: { ...r.merge, originals: bad } })), /merge\.originals must be true, false, or "major"/, bad);
    assert.throws(() => policy((r) => ({ ...r, review: { ...r.review, originals: bad } })), /review\.originals must be true, false, or "major"/, bad);
  }
});

test("examples/pr-repair.json merges npm majors for a small Next.js site", () => {
  const raw = JSON.parse(readFileSync(new URL("../../examples/pr-repair.json", import.meta.url), "utf8"));
  const p = parsePolicy(raw);
  assert.equal(p.eligibility.updates.npm_and_yarn, "all");
  assert.equal(p.merge.originals, "major");
  assert.equal(p.review.originals, false);
  assert.ok(p.validation.commands.includes("npm test"));
});

test("an original major with requireCodex waits for Codex on its head, and a failure is needs-human", () => {
  const p = policy((r) => ({ ...r, merge: { ...r.merge, originals: "major" }, review: { ...r.review, originals: "major", requireCodex: true } }));
  const base = { policy: p, limits: p.repair.limits };
  const reviewed = {
    ...snap().original,
    eligibility: { eligible: true, kind: "major" },
    review: { verdict: "pass", head: H("1"), base: H("b") },
  };
  const held = decide(snap({ ...base, original: reviewed }));
  assert.notEqual(held.state, "queued-merge");
  assert.deepEqual([held.state, held.action], ["waiting-review", "request-codex"]);
  const waiting = decide(snap({ ...base, original: { ...reviewed, codex: "pending" }, marks: { codex: true } }));
  assert.deepEqual([waiting.state, waiting.action], ["waiting-review", "none"]);
  // A new head has no mark, so the request is made again. A pending verdict is what an older head's pass looks like.
  const moved = { ...reviewed, pr: pr(167, H("3")), codex: "pending" };
  assert.equal(decide(snap({ ...base, original: moved, targetHead: H("3") })).action, "request-codex");
  const queued = decide(snap({ ...base, original: { ...reviewed, codex: "pass" } }));
  assert.deepEqual([queued.state, queued.action], ["queued-merge", "merge"]);
  const errored = decide(snap({ ...base, original: { ...reviewed, codex: "error" } }));
  assert.deepEqual([errored.state, errored.action], ["needs-human", "none"]);
  assert.match(errored.detail, /Codex review reported an error for this head/);
  // Findings use the replacement bounds: uneditable files stop, an editable file repairs.
  const outside = "docs/TODO.md";
  const blocked = decide(snap({ ...base, original: { ...reviewed, codex: "findings", findingFiles: [outside] } }));
  assert.deepEqual([blocked.state, blocked.action], ["needs-human", "none"]);
  assert.match(blocked.detail, /docs\/TODO\.md/);
  assert.equal(decide(snap({ ...base, original: { ...reviewed, codex: "findings", findingFiles: ["apps/api/src/x.ts"] } })).action, "repair");
  assert.equal(decide(snap({ ...base, original: { ...reviewed, codex: "findings", findingFiles: null } })).action, "repair");
  // requireCodex false still merges after the independent review.
  const off = policy((r) => ({ ...r, merge: { ...r.merge, originals: "major" }, review: { ...r.review, originals: "major", requireCodex: false } }));
  const plain = decide(snap({ policy: off, limits: off.repair.limits, original: reviewed }));
  assert.deepEqual([plain.state, plain.action], ["queued-merge", "merge"]);
  // A minor is not merged under "major", so Codex is not asked.
  const minor = { ...snap().original, eligibility: { eligible: true, kind: "non-major" }, codex: "pending" };
  assert.deepEqual([decide(snap({ ...base, original: minor })).state, decide(snap({ ...base, original: minor })).action], ["waiting-merge-path", "none"]);
});

test("a replacement needs a fresh independent review for its exact head and base", () => {
  const stale = decide(snap({ replacement: replacement({ review: { verdict: "pass", head: H("9"), base: H("b") } }), targetHead: H("2") }));
  assert.equal(stale.action, "review");
  const oldBase = decide(snap({ replacement: replacement({ review: { verdict: "pass", head: H("2"), base: H("a") } }), targetHead: H("2") }));
  assert.equal(oldBase.action, "review");
});

test("blocking review findings re-enter repair without a CI re-run", () => {
  assert.equal(decide(snap({ replacement: replacement({ review: { verdict: "fail", head: H("2"), base: H("b") } }), targetHead: H("2") })).action, "repair");
  assert.equal(decide(snap({ replacement: replacement({ codex: "findings" }), targetHead: H("2") })).action, "repair");
});

test("codex, obsolete agent threads, human threads, production, then merge", () => {
  assert.equal(decide(snap({ replacement: replacement({ codex: "pending" }), targetHead: H("2") })).action, "request-codex");
  assert.equal(decide(snap({ replacement: replacement({ codex: "pending" }), targetHead: H("2"), marks: { codex: true } })).state, "waiting-review");
  assert.equal(decide(snap({ replacement: replacement({ threads: { obsolete: 2, blocking: 0 } }), targetHead: H("2") })).action, "resolve-threads");
  assert.deepEqual(Object.values(decide(snap({ replacement: replacement({ threads: { obsolete: 0, blocking: 1 } }), targetHead: H("2") }))).slice(0, 2), ["needs-human", "none"]);
  assert.equal(decide(snap({ replacement: replacement(), targetHead: H("2"), productionHealthy: false })).state, "production-paused");
  const m = decide(snap({ replacement: replacement(), targetHead: H("2") }));
  assert.deepEqual([m.state, m.action], ["queued-merge", "merge"]);
});

test("production failure pauses a queued merge", () => {
  const d = decide(snap({ replacement: replacement({ pr: { ...replacement().pr, auto_merge: { merge_method: "squash" } } }), targetHead: H("2"), productionHealthy: false }));
  assert.deepEqual([d.state, d.action], ["production-paused", "pause-merge"]);
});

test("the original closes only after its replacement merged and its head still matches", () => {
  const merged = replacement({ merged: true });
  assert.equal(decide(snap({ replacement: merged })).action, "close-original");
  const moved = decide(snap({ replacement: merged, original: { ...snap().original, pr: pr(167, H("3")) } }));
  assert.deepEqual([moved.state, moved.action], ["needs-human", "none"]);
});

test("a stale or foreign replacement is not trusted", () => {
  assert.equal(decide(snap({ replacement: replacement({ provenance: { root: 167, rootHead: H("0") } }) })).action, "close-stale-replacement");
  assert.equal(decide(snap({ replacement: replacement({ eligibility: { eligible: false, reason: "someone else pushed" } }) })).state, "needs-human");
});

test("update kind and eligibility read Dependabot's own text", () => {
  assert.equal(updateKind({ title: "bump node from 24-bookworm-slim to 25-bookworm-slim" }), "major");
  assert.equal(updateKind({ title: "bump oven/bun from 1.4.0-slim to 1.4.4-slim" }), "non-major");
  // RooferChat #104: the body sentence ends with a period after the version.
  assert.equal(updateKind({ title: "chore(deps): bump ai from 6.0.238 to 7.0.153", body: "Bumps [ai](https://x) from 6.0.238 to 7.0.153.\n<p>Streams audio from 3 sources to 2 sinks</p>" }), "major");
  assert.equal(updateKind({ title: "bump the aws-sdk group with 2 updates", body: "Updates `@aws-sdk/client-s3` from 3.1.0 to 3.2.0\nUpdates `@aws-sdk/s3-request-presigner` from 3.1.0 to 3.2.0" }), "non-major");
  const p = policy((r) => ({ ...r, eligibility: { updates: { npm_and_yarn: "non-major", docker: "all" } } }));
  const base = { state: "open", draft: false, user: { login: "dependabot[bot]", type: "Bot" }, head: { ref: "dependabot/npm_and_yarn/ai-7", repo: { full_name: "o/r" } }, base: { ref: "main" }, changed_files: 2, body: "" };
  const commits = [{ author: { login: "dependabot[bot]" }, commit: { verification: { verified: true } } }];
  assert.match(originalEligibility(p, { ...base, title: "bump ai from 6.0.1 to 7.0.1" }, commits, "o/r").reason, /major npm_and_yarn/);
  assert.equal(originalEligibility(p, { ...base, title: "bump ai from 6.0.1 to 6.1.0" }, commits, "o/r").eligible, true);
  assert.match(originalEligibility(p, { ...base, title: "bump ai from 6.0.1 to 6.1.0" }, [...commits, { author: { login: "someone" }, commit: { verification: { verified: true } } }], "o/r").reason, /not a verified commit/);
  assert.match(originalEligibility(p, { ...base, user: { login: "NoahJenkins", type: "User" }, title: "x" }, commits, "o/r").reason, /eligible bot/);
  const docker = { ...base, head: { ref: "dependabot/docker/apps/api/x", repo: { full_name: "o/r" } }, title: "bump node from 24-bookworm-slim to 25-bookworm-slim" };
  assert.equal(originalEligibility(p, docker, commits, "o/r").eligible, true, "Docker majors are eligible where policy says all");
  const composePr = { ...base, head: { ref: "dependabot/docker_compose/services/optiplex-7040/coder/postgres-18.1", repo: { full_name: "o/r" } }, title: "Bump postgres from 17.11-bookworm to 18.1-bookworm" };
  assert.match(originalEligibility(p, composePr, commits, "o/r").reason, /docker_compose/);
  const allow = policy((r) => ({ ...r, eligibility: { updates: { docker_compose: "all" } } }));
  const major = originalEligibility(allow, composePr, commits, "o/r");
  assert.equal(major.eligible, true, "Compose majors are eligible where policy says all");
  assert.equal(major.ecosystem, "docker_compose");
  assert.equal(major.kind, "major");
  const hold = policy((r) => ({ ...r, eligibility: { updates: { docker_compose: "non-major" } } }));
  assert.match(originalEligibility(hold, composePr, commits, "o/r").reason, /major docker_compose/);
  const patch = { ...composePr, title: "Bump postgres from 17.11-bookworm to 17.12-bookworm" };
  assert.equal(originalEligibility(hold, patch, commits, "o/r").eligible, true);
});

test("a replacement is eligible only on the App's branch with App or bot commits", () => {
  const p = policy();
  const body = `<!-- pr-repair:{"root":167,"rootHead":"${H("1")}","nonce":"x"} -->`;
  const r = { user: { login: "app[bot]" }, body, head: { ref: "pr-repair/167", repo: { full_name: "o/r" } }, base: { ref: "main" } };
  const ok = [{ author: { login: "dependabot[bot]" }, commit: { verification: { verified: true } } }, { author: { login: "app[bot]" }, commit: { verification: { verified: true } } }];
  assert.equal(replacementEligibility(p, r, ok, { botLogin: "app[bot]", repo: "o/r" }).eligible, true);
  assert.equal(replacementEligibility(p, r, [...ok, { author: { login: "NoahJenkins" }, commit: { verification: { verified: true } } }], { botLogin: "app[bot]", repo: "o/r" }).eligible, false);
  assert.equal(replacementEligibility(p, { ...r, user: { login: "NoahJenkins" } }, ok, { botLogin: "app[bot]", repo: "o/r" }).eligible, false);
});

test("production pauses only merges pr-repair owns (RooferChat: release in progress)", () => {
  const p = policy((r) => ({ ...r, merge: { ...r.merge, originals: false } }));
  const queuedOriginal = { ...snap().original, pr: pr(101, H("1"), { auto_merge: { merge_method: "squash" } }) };
  // The repository's own workflow queued this original; pr-repair leaves it alone.
  const d = decide(snap({ policy: p, limits: p.repair.limits, productionHealthy: false, original: queuedOriginal }));
  assert.deepEqual([d.state, d.action], ["waiting-merge-path", "none"]);
  // Its own queued replacement is paused, and the original is not a pause target.
  const r = replacement({ pr: { ...replacement().pr, auto_merge: { merge_method: "squash" } } });
  const rd = decide(snap({ policy: p, limits: p.repair.limits, productionHealthy: false, original: queuedOriginal, replacement: r, targetHead: H("2") }));
  assert.deepEqual([rd.state, rd.action], ["production-paused", "pause-merge"]);
  assert.deepEqual(rd.pause, [200]);
  // Where pr-repair merges originals (Metriks), it pauses them too.
  const own = decide(snap({ productionHealthy: false, original: queuedOriginal }));
  assert.deepEqual([own.action, own.pause], ["pause-merge", [101]]);
});

// Metriks #183: Codex flagged only docs/TODO.md, which the model may not edit.
// Three paid repairs each returned no change before the budget ran out.
test("findings only in files the model may not edit go to a maintainer, unpaid", () => {
  const p = policy();
  const outside = "docs/TODO.md";
  assert.ok(!p.repair.editable.some((g) => g === outside));
  const d = decide(snap({ replacement: replacement({ codex: "findings", findingFiles: [outside] }), targetHead: H("2") }));
  assert.deepEqual([d.state, d.action], ["needs-human", "none"]);
  assert.match(d.detail, /docs\/TODO\.md/);
  // One editable file is enough for a repair; unknown locations still repair.
  const inside = "apps/api/src/x.ts";
  assert.equal(decide(snap({ replacement: replacement({ codex: "findings", findingFiles: [outside, inside] }), targetHead: H("2") })).action, "repair");
  assert.equal(decide(snap({ replacement: replacement({ codex: "findings", findingFiles: null }), targetHead: H("2") })).action, "repair");
  // A failing check is evidence the model may fix in editable files.
  assert.equal(decide(snap({ replacement: replacement({ codex: "findings", findingFiles: [outside], ci: red }), targetHead: H("2"), marks: { rerun: true } })).action, "repair");
});

test("an empty proposal spends the attempt and the next one hears which paths it may not edit", () => {
  const outside = ["src/a.test.ts"];
  const base = { marks: { rerun: true }, original: { ...snap().original, ci: red }, emptyRepairOnHead: true, emptyRepairOutside: outside };
  const first = decide(snap(base));
  assert.equal(first.action, "repair");
  assert.match(first.detail, /reserving repair 1\/2/);
  assert.match(first.detail, /previous proposal changed nothing/);
  assert.match(first.detail, /src\/a\.test\.ts/);
  const again = decide(snap({ ...base, usage: use({ repair: 1 }) }));
  assert.match(again.detail, /reserving repair 2\/2/);
  const done = decide(snap({ ...base, usage: use({ repair: 2 }) }));
  assert.deepEqual([done.state, done.action], ["needs-human", "none"]);
  assert.match(done.detail, /attempts are used \(2\/2\)/);
  assert.match(done.detail, /changed nothing/);
  // Metriks sets repairPerPr to 3. The cap stays the policy's, and needs-human waits for it.
  const p = policy((raw) => ({ ...raw, repair: { ...raw.repair, limits: { repairPerPr: 3 } } }));
  const wide = { ...base, policy: p, limits: p.repair.limits };
  assert.equal(decide(snap({ ...wide, usage: use({ repair: 2 }) })).action, "repair");
  assert.equal(decide(snap({ ...wide, usage: use({ repair: 3 }) })).state, "needs-human");
  // Findings only in files repair may not edit still stop before another paid attempt.
  const held = decide(snap({ replacement: replacement({ codex: "findings", findingFiles: ["docs/TODO.md"] }), targetHead: H("2"), emptyRepairOnHead: true, usage: use({ repair: 1 }) }));
  assert.equal(held.state, "needs-human");
  assert.match(held.detail, /may not edit/);
});

// ark: protection requires up-to-date branches, pr-repair merges originals, and
// no account Dependabot obeys is configured. #180-#183 sat behind main for days.
test("an original the App touched that cannot be proven sound goes to a maintainer, not out of scope", () => {
  const o = { ...snap().original, eligibility: { eligible: false, reason: "a commit is not a verified commit by the update bot" }, refreshed: true };
  const d = decide(snap({ original: o }));
  assert.deepEqual([d.state, d.action], ["needs-human", "none"]);
  assert.match(d.detail, /@dependabot recreate/);
});

test("a refreshed original that later conflicts goes to a maintainer: Dependabot no longer rebases it", () => {
  const dirty = { ...snap().original, pr: pr(180, H("1"), { mergeable_state: "dirty" }), refreshed: true };
  const d = decide(snap({ original: dirty }));
  assert.deepEqual([d.state, d.action], ["needs-human", "none"]);
  assert.match(d.detail, /@dependabot recreate/);
});

test("a green, behind original with no rebase authority is refreshed by the App once per head", () => {
  const behind = { ...snap().original, pr: pr(180, H("1"), { mergeable_state: "behind" }), ci: green };
  assert.equal(decide(snap({ original: behind })).action, "refresh");
  assert.notEqual(decide(snap({ original: behind, marks: { refresh: true } })).action, "refresh");
  // Never where another workflow owns the original's merge.
  const p = policy((r) => ({ ...r, merge: { ...r.merge, originals: false } }));
  assert.notEqual(decide(snap({ policy: p, limits: p.repair.limits, original: behind })).action, "refresh");
});

test("an original may carry the App's own verified merge-from-main commits, nothing else", () => {
  const p = policy();
  const base = { state: "open", draft: false, user: { login: "dependabot[bot]", type: "Bot" }, head: { ref: "dependabot/npm_and_yarn/x", repo: { full_name: "o/r" } }, base: { ref: "main" }, changed_files: 2, body: "", title: "bump x from 1.0.0 to 1.0.1" };
  const bot = { author: { login: "dependabot[bot]" }, commit: { verification: { verified: true } }, parents: [{ sha: "a" }] };
  const appMerge = { author: { login: "pr-repair-app[bot]" }, commit: { verification: { verified: true } }, parents: [{ sha: "a" }, { sha: "b" }] };
  const sound = { sha: "m", ...appMerge };
  const ids = { trustedRefreshes: new Set(["m"]) };
  assert.equal(originalEligibility(p, base, [bot, sound], "o/r", ids).eligible, true);
  assert.match(originalEligibility(p, base, [bot, { ...sound, sha: "other" }], "o/r", ids).reason, /not a verified commit/, "only commits proven to be clean refreshes");
  assert.match(originalEligibility(p, base, [bot, { ...sound, commit: { verification: { verified: false } } }], "o/r", ids).reason, /not a verified commit/);
  assert.match(originalEligibility(p, base, [bot, sound], "o/r").reason, /not a verified commit/, "nothing proven, no exception");
});

test("a failure at a declared environment check reaches a maintainer before any re-run or paid repair (Metriks #195)", () => {
  const environment = [{ check: "browser e2e", step: "verify preinstalled browser version", reason: "the Dell runner image pins Playwright; rebuild it in homelab first" }];
  const failed = { state: "failure", failed: ["browser e2e"], missing: [], environment };
  const d = decide(snap({ original: { ...snap().original, ci: failed } }));
  assert.deepEqual([d.state, d.action], ["needs-human", "none"]);
  assert.match(d.detail, /browser e2e \/ verify preinstalled browser version/);
  assert.match(d.detail, /rebuild it in homelab first/);
  assert.match(d.detail, /No repair is attempted/);
  const later = decide(snap({ marks: { rerun: true }, original: { ...snap().original, ci: failed } }));
  assert.deepEqual([later.state, later.action], ["needs-human", "none"]);
  // A replacement's own CI failing the same way is handled alike.
  const rd = decide(snap({ replacement: replacement({ ci: failed, review: null }) }));
  assert.deepEqual([rd.state, rd.action], ["needs-human", "none"]);
  // Without the evidence the normal path is unchanged.
  assert.equal(decide(snap({ original: { ...snap().original, ci: { ...failed, environment: null } } })).action, "rerun-ci");
});

test("environment evidence counts only when every other required check has finished", () => {
  const environment = [{ check: "browser e2e", step: "verify preinstalled browser version", reason: "rebuild the Dell image" }];
  const withPending = decide(snap({ original: { ...snap().original, ci: { state: "failure", failed: ["browser e2e"], missing: ["verify"], environment } } }));
  assert.equal(withPending.state, "waiting-ci", "a pending sibling may still fail for another reason");
  assert.notEqual(withPending.action, "repair");
  const interrupted = decide(snap({ original: { ...snap().original, ci: { state: "interrupted", failed: [], missing: [], environment } } }));
  assert.deepEqual([interrupted.state, interrupted.action], ["waiting-ci", "rerun-ci"]);
  const pending = decide(snap({ original: { ...snap().original, ci: { state: "pending", failed: [], missing: ["browser e2e"], environment } } }));
  assert.deepEqual([pending.state, pending.action], ["waiting-ci", "none"]);
});
