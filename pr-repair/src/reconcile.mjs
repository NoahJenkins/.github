// plan mode: reconcile every eligible pull request, take the non-model steps,
// reserve model and sync work durably, and publish an actionable status.
import { BLOCKED, NO_CHANGE, conclusionFor, decide, originalsApply, STATES } from "./decide.mjs";
import { digest } from "./digest.mjs";
import { REPLACEMENT_PREFIX, dependabotRebases, ecosystemOf, originalEligibility, parseProvenance, replacementEligibility } from "./eligibility.mjs";
import { encodeLedger, mark, marked, prune, readLedger, reserve, RESERVATION_TTL, transition, usage } from "./ledger.mjs";
import { inferenceGaps } from "./policy.mjs";
import { driftOverlap, fieldFilesAt, fileAt, originalRequest, soundRefreshes, syncFor } from "./repo.mjs";
import { STATUS_CHECK, ciState, classifyThreads, codexState, environmentFailure, findingFiles, productionHealth, reviewResult, reviewThreads } from "./signals.mjs";

export const STATE_LABEL = "pr-repair";
export const NEEDS_HUMAN_LABEL = "needs-human";
const DASHBOARD = "<!-- pr-repair-dashboard:v1 -->";
const MAX_TASKS = 6;
const UPDATED = "Last change: ";
// A flaky GitHub read is retried on later scheduled runs. Three defers, then
// a person. None of them spends a repair attempt.
export const TRANSIENT_EVAL_LIMIT = 3;

export function isTransientEvaluationError(e) {
  const msg = String(e?.message ?? "");
  const status = Number(e?.status);
  if (status === 429 || status >= 500) return true;
  if (e?.name === "AbortError" || e?.name === "TimeoutError") return true;
  return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|network timeout|UND_ERR_|-> (?:429|5\d\d)\b/i.test(msg);
}

const evalMarkPrefix = (number, head) => `${number}:${head}:eval-transient:`;

function transientEvalCount(ledger, number, head) {
  const prefix = evalMarkPrefix(number, head);
  return Object.keys(ledger.marks ?? {}).filter((k) => k.startsWith(prefix)).length;
}

function clearTransientEvalMarks(ledger, number, head) {
  const prefix = evalMarkPrefix(number, head);
  const marks = Object.fromEntries(Object.entries(ledger.marks ?? {}).filter(([k]) => !k.startsWith(prefix)));
  return Object.keys(marks).length === Object.keys(ledger.marks ?? {}).length ? ledger : { ...ledger, marks };
}

export async function findStateIssue(ctx) {
  const issues = await ctx.gh.paginate(`/repos/${ctx.repo}/issues?state=open&labels=${STATE_LABEL}&creator=${encodeURIComponent(ctx.botLogin)}`);
  const mine = issues.filter((i) => !i.pull_request && i.user?.id === ctx.botId && i.body?.startsWith(DASHBOARD));
  if (mine.length > 1) throw new Error("several pr-repair state issues are open; close the extras (operator action)");
  if (mine.length) return mine[0];
  try {
    await ctx.gh.post(`/repos/${ctx.repo}/labels`, { name: STATE_LABEL, color: "5319E7", description: "pr-repair controller state" });
  } catch (e) {
    if (e.status !== 422) throw e;
  }
  return ctx.gh.post(`/repos/${ctx.repo}/issues`, { title: "pr-repair status", labels: [STATE_LABEL], body: `${DASHBOARD}\nNo pull requests evaluated yet.` });
}

export async function loadLedger(ctx, issue) {
  if (!issue.number) return { ledger: (await import("./ledger.mjs")).emptyLedger(), commentId: null };
  const comments = await ctx.gh.paginate(`/repos/${ctx.repo}/issues/${issue.number}/comments`);
  return readLedger(comments, ctx.botId);
}

// Optimistic persistence: re-read before writing, verify after.
export async function saveLedger(ctx, issue, state, next) {
  const body = encodeLedger(next);
  if (ctx.gh.dryRun) return ctx.log("[dry-run] ledger not saved");
  if (state.commentId) {
    const current = await ctx.gh.get(`/repos/${ctx.repo}/issues/comments/${state.commentId}`);
    if (current.body !== state.raw) throw new Error("the ledger changed concurrently; failing closed");
    const saved = await ctx.gh.patch(`/repos/${ctx.repo}/issues/comments/${state.commentId}`, { body });
    if (saved.body !== body || saved.user?.id !== ctx.botId) throw new Error("ledger write could not be verified");
  } else {
    const saved = await ctx.gh.post(`/repos/${ctx.repo}/issues/${issue.number}/comments`, { body });
    if (saved.body !== body || saved.user?.id !== ctx.botId) throw new Error("ledger write could not be verified");
    state.commentId = saved.id;
  }
  state.raw = body;
  state.ledger = next;
}

// Step metadata of each failed required check's Actions job (the job id is the
// check run id), read only when the policy declares a step for every one.
async function environmentEvidence(ctx, checks, ci) {
  const declared = ctx.policy.ci.environmentChecks;
  if (ci.state !== "failure" || ci.missing.length || !ci.failed.every((name) => declared.some((d) => d.check === name))) return null;
  const failed = [];
  for (const name of ci.failed) {
    const run = checks.filter((c) => c.name === name && c.app?.id === ctx.policy.ci.checkAppId).sort((a, b) => b.id - a.id)[0];
    const steps = await ctx.gh.get(`/repos/${ctx.repo}/actions/jobs/${run.id}`).then((j) => j.steps ?? null, () => null);
    failed.push({ check: name, steps });
  }
  return environmentFailure(declared, failed);
}

async function checksAt(ctx, sha) {
  return ctx.gh.paginate(`/repos/${ctx.repo}/commits/${sha}/check-runs?filter=latest`, { key: "check_runs" });
}

// "add" or "remove" the needs-human label, or "skip" when this pull request is
// outside the policy and must not be touched. unsupported-scope is labelled
// only for an ecosystem eligibility.updates lists.
export function backstopLabel(state, pr, policy) {
  if (state === "unsupported-scope") {
    const eco = ecosystemOf(pr.head?.ref);
    if (!eco || policy.eligibility.updates[eco] === undefined) return "skip";
    return "add";
  }
  return BLOCKED.has(state) ? "add" : "remove";
}

const labelNames = (pr) => (pr.labels ?? []).map((l) => (typeof l === "string" ? l : l.name));

async function ensureNeedsHumanLabel(ctx) {
  if (ctx.needsHumanLabelReady) return;
  try {
    await ctx.gh.post(`/repos/${ctx.repo}/labels`, {
      name: NEEDS_HUMAN_LABEL,
      color: "B60205",
      description: "pr-repair: a maintainer must act on this update",
    });
  } catch (e) {
    if (e.status !== 422) throw e;
  }
  ctx.needsHumanLabelReady = true;
}

// Labels the original only. No comment, no mention. No request when the label
// is already what this state requires. Creating the label is once per run.
async function syncNeedsHumanLabel(ctx, pr, state) {
  const action = backstopLabel(state, pr, ctx.policy);
  if (action === "skip") return;
  const has = labelNames(pr).includes(NEEDS_HUMAN_LABEL);
  if ((action === "add" && has) || (action === "remove" && !has)) return;
  if (action === "add") {
    await ensureNeedsHumanLabel(ctx);
    await ctx.gh.post(`/repos/${ctx.repo}/issues/${pr.number}/labels`, { labels: [NEEDS_HUMAN_LABEL] });
    return;
  }
  await ctx.gh.del(`/repos/${ctx.repo}/issues/${pr.number}/labels/${encodeURIComponent(NEEDS_HUMAN_LABEL)}`);
}

export async function setStatusCheck(ctx, sha, decision, number, { conclusion = conclusionFor(decision.state) } = {}) {
  const existing = (await checksAt(ctx, sha)).filter((c) => c.name === STATUS_CHECK && c.app?.id === ctx.appId).sort((a, b) => b.id - a.id)[0];
  const summary = `${decision.detail}\n\nPull request #${number}. ${STATES[decision.state] ?? ""}`;
  const body = {
    status: "completed",
    conclusion,
    output: { title: `pr-repair: ${decision.state}`, summary: `${summary}\n\n[Controller run](${ctx.runUrl ?? ""})`.slice(0, 4000) },
  };
  // The run link changes every run; rewriting an unchanged check is noise.
  const stripRun = (t) => String(t ?? "").replace(/\n\n\[Controller run\]\([^)]*\)$/, "");
  if (existing && existing.conclusion === conclusion && existing.output?.title === body.output.title && stripRun(existing.output?.summary) === stripRun(body.output.summary)) return;
  if (existing) await ctx.gh.patch(`/repos/${ctx.repo}/check-runs/${existing.id}`, body);
  else await ctx.gh.post(`/repos/${ctx.repo}/check-runs`, { name: STATUS_CHECK, head_sha: sha, ...body });
}

// Interrupted publication recovery: an entry stuck in publishing is published
// only when the branch head carries its nonce; otherwise it is failed and the
// ambiguous write is never replayed.
async function settleStale(ctx, ledger) {
  let next = ledger;
  for (const e of ledger.entries) {
    const age = Date.parse(ctx.now) - Date.parse(e.updatedAt ?? e.createdAt);
    if (e.status === "reserved" && age > RESERVATION_TTL) next = transition(next, e.nonce, "expired", { note: "worker never published; attempt stays consumed" });
    if (e.status === "publishing" && age > 15 * 60000) {
      let sha = null;
      if (e.kind !== "review") {
        try {
          const ref = await ctx.gh.get(`/repos/${ctx.repo}/git/ref/heads/${REPLACEMENT_PREFIX}${e.root}`);
          const commit = await ctx.gh.get(`/repos/${ctx.repo}/git/commits/${ref.object.sha}`);
          if (commit.message.includes(`PR-Repair-Nonce: ${e.nonce}`)) sha = commit.sha;
        } catch (err) {
          if (err.status !== 404) throw err;
        }
      }
      next = sha ? transition(next, e.nonce, "published", { resultSha: sha, note: "recovered after interrupted publication" }) : transition(next, e.nonce, "failed", { note: "publication was interrupted; not replayed" });
    }
  }
  return next;
}

// A commit that landed without its pull request (the job died in between) gets
// its pull request now, once, from the recorded reservation.
async function recoverReplacements(ctx, ledger) {
  let next = ledger;
  for (const e of ledger.entries.filter((x) => x.status === "published" && x.kind !== "review" && x.target === x.root && !x.replacement && x.resultSha)) {
    const branch = `${REPLACEMENT_PREFIX}${e.root}`;
    const prs = await ctx.gh.paginate(`/repos/${ctx.repo}/pulls?state=all&head=${encodeURIComponent(`${ctx.repo.split("/")[0]}:${branch}`)}`, { max: 100 });
    const existing = prs.find((p) => p.user?.login === ctx.botLogin);
    let number = existing?.number;
    if (!existing) {
      const o = await ctx.gh.get(`/repos/${ctx.repo}/pulls/${e.root}`);
      let ref = null;
      try {
        ref = await ctx.gh.get(`/repos/${ctx.repo}/git/ref/heads/${branch}`);
      } catch (err) {
        if (err.status !== 404) throw err;
      }
      if (o.state !== "open" || o.head.sha !== e.rootHead || ref?.object?.sha !== e.resultSha) continue;
      const { openReplacement } = await import("./tasks.mjs");
      number = (await openReplacement(ctx, e, branch)).number;
      ctx.log(`#${e.root}: recovered replacement #${number} after interrupted publication`);
    }
    const i = next.entries.findIndex((x) => x.nonce === e.nonce);
    next = { ...next, entries: next.entries.map((x, k) => (k === i ? { ...x, replacement: number } : x)) };
  }
  return next;
}

async function legacyAttempts(ctx, sha) {
  if (!ctx.policy.legacy.attemptChecks.length) return 0;
  const runs = await ctx.gh.paginate(`/repos/${ctx.repo}/commits/${sha}/check-runs`, { key: "check_runs" });
  return runs.filter((r) => ctx.policy.legacy.attemptChecks.some((c) => c.name === r.name && c.appId === r.app?.id)).length;
}

async function act(ctx, d, { o, r, target, reviewSha }) {
  const { gh, repo } = ctx;
  const pr = target;
  const fresh = async (n, sha) => {
    const cur = await gh.get(`/repos/${repo}/pulls/${n}`);
    if (cur.state !== "open" || cur.head.sha !== sha) throw new Error(`#${n} moved before ${d.action}`);
    return cur;
  };
  switch (d.action) {
    case "request-rebase":
      if (!ctx.approverGh) throw new Error("only an account with push access can ask Dependabot to rebase");
      await fresh(o.number, o.head.sha);
      await ctx.approverGh.post(`/repos/${repo}/issues/${o.number}/comments`, { body: "@dependabot rebase\n\n<sub>Requested once for this head by pr-repair.</sub>" });
      return "rebase";
    case "refresh":
      await fresh(pr.number, pr.head.sha);
      await gh.put(`/repos/${repo}/pulls/${pr.number}/update-branch`, { expected_head_sha: pr.head.sha });
      return "refresh";
    case "rerun-ci": {
      const runs = await gh.paginate(`/repos/${repo}/actions/runs?head_sha=${pr.head.sha}&event=pull_request`, { key: "workflow_runs", max: 200 });
      for (const run of runs.filter((x) => ["failure", "cancelled", "timed_out", "startup_failure"].includes(x.conclusion))) await gh.post(`/repos/${repo}/actions/runs/${run.id}/rerun-failed-jobs`);
      return "rerun";
    }
    case "close-stale-replacement":
      await gh.post(`/repos/${repo}/issues/${r.pr.number}/comments`, { body: `${d.detail}\n\n<sub>pr-repair</sub>` });
      await gh.patch(`/repos/${repo}/pulls/${r.pr.number}`, { state: "closed" });
      await gh.del(`/repos/${repo}/git/refs/heads/${REPLACEMENT_PREFIX}${o.number}`);
      return null;
    case "close-original": {
      const cur = await fresh(o.number, r.provenance.rootHead);
      await gh.post(`/repos/${repo}/issues/${cur.number}/comments`, { body: `Superseded by #${r.pr.number}, which merged this update with validated repairs. Closing.\n\n<sub>pr-repair</sub>` });
      await gh.patch(`/repos/${repo}/pulls/${cur.number}`, { state: "closed" });
      return null;
    }
    case "request-codex":
      await fresh(pr.number, pr.head.sha);
      await (ctx.approverGh ?? gh).post(`/repos/${repo}/issues/${pr.number}/comments`, { body: `@codex review\n\n<!-- pr-repair-codex:${pr.head.sha} -->` });
      return "codex";
    case "resolve-threads":
      for (const id of r.threadIds.obsolete) {
        await gh.graphql("mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}", { id });
      }
      return null;
    case "pause-merge":
      for (const p of [o, r?.pr].filter((x) => x?.auto_merge && d.pause?.includes(x.number))) {
        await gh.graphql("mutation($id:ID!){disablePullRequestAutoMerge(input:{pullRequestId:$id}){pullRequest{id}}}", { id: p.node_id });
      }
      return null;
    case "merge": {
      const cur = await fresh(pr.number, reviewSha);
      if (cur.base.sha !== ctx.baseSha && cur.mergeable_state === "behind") throw new Error("base moved before merge");
      const reviews = ctx.policy.merge.approve !== "none" ? await gh.paginate(`/repos/${repo}/pulls/${pr.number}/reviews`) : [];
      if (ctx.policy.merge.approve !== "none" && !reviews.some((x) => x.state === "APPROVED" && x.commit_id === reviewSha)) {
        const approver = ctx.policy.merge.approve === "approver-token" ? ctx.approverGh : gh;
        if (!approver) throw new Error("merge.approve is approver-token but no approver token was provided");
        await approver.post(`/repos/${repo}/pulls/${pr.number}/reviews`, {
          commit_id: reviewSha,
          event: "APPROVE",
          body: "pr-repair: required checks, independent current-head review, protected scope, and production health verified for this exact head.",
        });
      }
      await fresh(pr.number, reviewSha);
      try {
        await gh.graphql("mutation($id:ID!,$head:GitObjectID!){enablePullRequestAutoMerge(input:{pullRequestId:$id,expectedHeadOid:$head,mergeMethod:SQUASH}){pullRequest{id}}}", { id: cur.node_id, head: reviewSha });
      } catch (e) {
        // GitHub refuses auto-merge once nothing is left to wait for (Metriks
        // #186: "unstable status"). Merge now, bound to the same reviewed head;
        // rulesets still decide whether the merge is allowed.
        if (!/is in (clean|unstable|has_hooks) status/i.test(e.message)) throw e;
        await gh.graphql("mutation($id:ID!,$head:GitObjectID!){mergePullRequest(input:{pullRequestId:$id,expectedHeadOid:$head,mergeMethod:SQUASH}){pullRequest{id}}}", { id: cur.node_id, head: reviewSha });
      }
      return null;
    }
    default:
      return null;
  }
}

// ctx: {gh, approverGh?, repo, policy, appId, botId, botLogin, enabled, credentialReady, exclusiveActive, now, log, runUrl, baseSha}
export async function runPlan(ctx) {
  const { gh, repo, policy } = ctx;
  const rows = [];
  const tasks = [];
  const policyDigest = digest(policy);
  ctx.baseSha = ctx.refSha ?? (await gh.get(`/repos/${repo}/git/ref/heads/${policy.defaultBranch}`)).object.sha;
  const gaps = inferenceGaps(policy, { credentialReady: ctx.credentialReady });

  // List the open pull requests first: when nothing is eligible or in flight,
  // the expensive setup below (production health, workflow runs, config) is skipped.
  const open = await gh.paginate(`/repos/${repo}/pulls?state=open&base=${policy.defaultBranch}`);
  const originals = open.filter((p) => policy.eligibility.authors.includes(p.user?.login));
  const replacements = new Map();
  for (const p of open.filter((x) => x.user?.login === ctx.botLogin && x.head.ref.startsWith(REPLACEMENT_PREFIX))) {
    const prov = parseProvenance(p.body);
    if (prov) replacements.set(prov.root, p);
  }
  const pausable = open.filter((x) => x.auto_merge && policy.merge.pauseBranches.includes(x.head.ref) && x.head.repo?.full_name === repo);
  const idle = !originals.length && !replacements.size && !pausable.length;

  const issue = ctx.enabled ? await findStateIssue(ctx) : { number: 0 };
  const state = await loadLedger(ctx, issue);
  state.ledger = state.ledger ?? (await import("./ledger.mjs")).emptyLedger();
  let ledger = await settleStale(ctx, state.ledger);
  if (ctx.enabled && !idle) ledger = await recoverReplacements(ctx, ledger);
  const production = idle ? { healthy: true, skipped: true, reason: "not checked: no eligible pull requests" } : await productionHealth(gh, repo, policy, ctx.baseSha);
  // A handoff waits until every declared legacy workflow has drained, whatever
  // concurrency group it uses, so two controllers never act at once.
  let exclusiveDetail = null;
  for (const wf of idle ? [] : ctx.exclusiveWorkflows ?? []) {
    for (const status of ["in_progress", "queued", "waiting", "pending", "requested"]) {
      const runs = await gh.paginate(`/repos/${repo}/actions/workflows/${encodeURIComponent(wf)}/runs?status=${status}`, { key: "workflow_runs", max: 100 });
      if (runs.length && !exclusiveDetail) exclusiveDetail = `${wf} run ${runs[0].id} is still ${status}; pr-repair acts once it has finished, so two controllers never act at once.`;
    }
  }
  // GitHub reports "behind" only when protection requires an up-to-date branch.
  const strict = true;
  // Whether Dependabot rebases conflicts itself depends on its own config.
  const dependabotConfig = idle ? null : (await fileAt(gh, repo, ".github/dependabot.yml", ctx.baseSha)) ?? (await fileAt(gh, repo, ".github/dependabot.yaml", ctx.baseSha));

  // A merged replacement is found by its head branch, one small call per
  // eligible original. History is never paginated, and a failed read fails
  // that pull request's evaluation instead of meaning "never merged".
  async function mergedReplacement(number) {
    const branch = `${REPLACEMENT_PREFIX}${number}`;
    const closed = await gh.get(`/repos/${repo}/pulls?state=closed&head=${encodeURIComponent(`${repo.split("/")[0]}:${branch}`)}&per_page=10`);
    return closed.filter((x) => x.merged_at && x.user?.login === ctx.botLogin && x.head.ref === branch && parseProvenance(x.body)?.root === number).sort((a, b) => Date.parse(b.merged_at) - Date.parse(a.merged_at))[0] ?? null;
  }

  for (const listed of originals.sort((a, b) => a.number - b.number)) {
    const headSha = listed.head?.sha ?? "";
    const ledgerBefore = ledger;
    const tasksBefore = tasks.length;
    try {
      const o = await gh.get(`/repos/${repo}/pulls/${listed.number}`);
      const oCommits = await gh.paginate(`/repos/${repo}/pulls/${o.number}/commits`, { max: 250 });
      const trustedRefreshes = await soundRefreshes(gh, repo, { commits: oCommits, head: o.head.sha, baseSha: ctx.baseSha, botLogin: ctx.botLogin, authors: policy.eligibility.authors });
      const eligibility = originalEligibility(policy, o, oCommits, repo, { trustedRefreshes });
      if (eligibility.eligible && ledger.legacy[String(o.number)] === undefined && policy.legacy.attemptChecks.length) {
        ledger = { ...ledger, legacy: { ...ledger.legacy, [String(o.number)]: await legacyAttempts(ctx, o.head.sha) } };
      }
      const s = {
        policy,
        enabled: ctx.enabled,
        exclusiveActive: ctx.exclusiveActive || Boolean(exclusiveDetail),
        exclusiveDetail,
        inferenceGaps: gaps,
        productionHealthy: production.healthy,
        productionReason: `Merges paused: ${production.reason}.`,
        strict,
        canAskRebase: Boolean(ctx.approverGh),
        autoRebase: dependabotRebases(dependabotConfig, o.head.ref),
        botLogin: ctx.botLogin,
        baseSha: ctx.baseSha,
        limits: policy.repair.limits,
        usage: usage(ledger, o.number, ctx.now),
        original: { pr: o, eligibility, moves: [], ci: { state: "pending", failed: [], missing: [] }, refreshed: oCommits.some((c) => c.author?.login === ctx.botLogin) },
        replacement: null,
        marks: {},
      };
      let r = null;
      let target = o;
      if (ctx.enabled && eligibility.eligible) {
        const req = await originalRequest(gh, repo, policy, ctx.baseSha, o.head.sha);
        s.original.moves = req.moves;
        // Some runtimes live outside the repository too (for example a CI runner
        // image); their major moves stay with a maintainer by policy.
        const held = req.moves.find((m) => policy.runtimes.find((r) => r.name === m.runtime)?.majors === "maintainer" && m.from.major !== m.to.major);
        if (held) s.original.eligibility = { eligible: false, reason: `${held.runtime} ${held.from.major} → ${held.to.major} is a major runtime move; this repository keeps those with a maintainer (runtimes[].majors).` };
        const rp = replacements.get(o.number);
        const mp = await mergedReplacement(o.number);
        if (mp) {
          r = { pr: mp, merged: true, provenance: parseProvenance(mp.body) };
        } else if (rp) {
          const full = await gh.get(`/repos/${repo}/pulls/${rp.number}`);
          const commits = await gh.paginate(`/repos/${repo}/pulls/${rp.number}/commits`, { max: 250 });
          const elig = replacementEligibility(policy, full, commits, { botLogin: ctx.botLogin, repo });
          r = { pr: full, eligibility: elig, provenance: parseProvenance(full.body), merged: false };
          target = full;
        }
        const checks = await checksAt(ctx, target.head.sha);
        const t = r && !r.merged ? r : s.original;
        t.ci = ciState(checks, policy.ci.requiredChecks, policy.ci.checkAppId);
        t.ci.environment = await environmentEvidence(ctx, checks, t.ci);
        if (req.moves.length) {
          try {
            const fields = await fieldFilesAt(gh, repo, policy, req.moves, target.head.sha);
            t.syncNeeded = syncFor(policy, req.moves, fields).edits.size > 0;
          } catch (e) {
            s.original.syncError = e.message;
          }
        }
        if (r && !r.merged) {
          r.review = reviewResult(checks, { appId: ctx.appId, head: target.head.sha, ledger });
          // A review stays current while main only changes files this
          // replacement does not (Metriks #186: pin-only workflow edits).
          if (r.review && r.review.base !== ctx.baseSha) {
            const files = await gh.get(`/repos/${repo}/compare/${ctx.baseSha}...${target.head.sha}`).then((c) => c.files ?? [], () => null);
            const paths = files?.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean));
            const overlap = files && files.length < 300 ? await driftOverlap(gh, repo, r.review.base, ctx.baseSha, paths) : null;
            if (overlap?.length === 0) r.review = { ...r.review, base: ctx.baseSha, reviewedBase: r.review.base };
          }
          r.codex = policy.review.requireCodex ? await codexState(gh, repo, target.number, target.head.sha) : null;
          if (r.codex === "findings" || r.review?.verdict === "fail") {
            const reviewComments = r.codex === "findings" ? await gh.paginate(`/repos/${repo}/pulls/${target.number}/comments`) : [];
            r.findingFiles = findingFiles({ codex: r.codex, reviewComments, review: r.review, head: target.head.sha });
          }
          const threads = await reviewThreads(gh, repo, target.number);
          const signedOff = r.review?.verdict === "pass" && (!policy.review.requireCodex || r.codex === "pass");
          const cls = classifyThreads(threads, { agentLogins: [...policy.review.agentLogins, ctx.botLogin], head: target.head.sha });
          // Obsolete agent threads are resolved only after a fresh signoff.
          r.threadIds = cls;
          r.threads = { obsolete: signedOff ? cls.obsolete.length : 0, blocking: signedOff ? cls.blocking.length : cls.blocking.length + cls.obsolete.length };
          const reviews = await gh.paginate(`/repos/${repo}/pulls/${target.number}/reviews`);
          r.approved = reviews.some((x) => x.state === "APPROVED" && x.commit_id === target.head.sha);
        } else if (!r) {
          // A review of the original itself (review.originals) is the same check
          // the replacement path reads. No extra request: the checks are loaded.
          s.original.review = reviewResult(checks, { appId: ctx.appId, head: o.head.sha, ledger });
          // Codex on an original pr-repair will merge, read the same way as a
          // replacement: this head only. Approver token when the request is sent.
          if (s.original.eligibility.eligible && originalsApply(policy.merge.originals, s.original) && policy.review.requireCodex) {
            s.original.codex = await codexState(gh, repo, o.number, o.head.sha);
            if (s.original.codex === "findings") {
              const reviewComments = await gh.paginate(`/repos/${repo}/pulls/${o.number}/comments`);
              s.original.findingFiles = findingFiles({ codex: s.original.codex, reviewComments, review: s.original.review, head: o.head.sha });
            }
          }
        }
        s.replacement = r;
        const key = (k) => `${o.number}:${target.head.sha}:${k}`;
        const emptyRepairs = ledger.entries.filter((e) => e.kind === "repair" && e.root === o.number && e.head === target.head.sha && e.status === "failed" && e.feedback?.reasons?.includes(NO_CHANGE));
        s.emptyRepairOnHead = emptyRepairs.length > 0;
        s.emptyRepairOutside = [...new Set(emptyRepairs.flatMap((e) => e.feedback?.outsideEditable ?? []))];
        s.marks = { rebase: marked(ledger, key("rebase")), refresh: marked(ledger, key("refresh")), rerun: marked(ledger, key("rerun")), codex: marked(ledger, key("codex")) };
      }
      s.targetHead = target.head.sha;
      const d = decide(s);
      ctx.log(`#${o.number}${r && !r.merged ? ` (replacement #${r.pr.number})` : ""}: ${d.state} / ${d.action}: ${d.detail}`);

      if (["sync", "repair", "review"].includes(d.action)) {
        if (tasks.length >= MAX_TASKS) {
          d.state = "waiting-ci";
          d.detail = "The task batch is full; deferred to the next run without reserving an attempt.";
        } else {
          const res = reserve(ledger, { kind: d.action, root: o.number, target: target.number, head: target.head.sha, base: ctx.baseSha, rootHead: o.head.sha, transport: policy.inference.transport, model: policy.inference.model?.[d.action] ?? null }, policy.repair.limits, ctx.now);
          if (res.entry) {
            ledger = res.ledger;
            const feedback = ledger.entries.filter((e) => e.root === o.number && e.status === "failed").slice(-3).map((e) => ({ kind: e.kind, head: e.head, note: e.note, ...(e.feedback ?? {}) }));
            tasks.push({ nonce: res.entry.nonce, kind: d.action, root: o.number, target: target.number, head: target.head.sha, base: ctx.baseSha, rootHead: o.head.sha, policyDigest, ...(d.action === "repair" && feedback.length ? { feedback } : {}) });
          } else {
            d.state = res.exhausted ? "exhausted" : "waiting-ci";
            d.detail = res.reason;
          }
        }
      } else if (d.action !== "none" && ctx.enabled) {
        const markName = await act(ctx, d, { o, r, target, reviewSha: target.head.sha });
        if (markName) ledger = mark(ledger, `${o.number}:${target.head.sha}:${markName}`, ctx.now);
      }
      ledger = clearTransientEvalMarks(ledger, listed.number, headSha);
      rows.push({ number: o.number, target: target.number, head: target.head.sha, state: d.state, detail: d.detail });
      // Every update gets its state on the pull request. Out of scope it is
      // informational (neutral), so it never blocks another workflow's merge.
      if (ctx.enabled && (eligibility.eligible || o.head.repo?.full_name === repo)) {
        await setStatusCheck(ctx, target.head.sha, d, o.number, d.state === "unsupported-scope" ? { conclusion: "neutral" } : {});
        if (target !== o && !r?.merged) await setStatusCheck(ctx, o.head.sha, { ...d, detail: `Replacement #${target.number}: ${d.detail}` }, o.number);
        await syncNeedsHumanLabel(ctx, o, d.state);
      }
    } catch (e) {
      ctx.log(`#${listed.number}: evaluation failed: ${e.message}`);
      const detail = `evaluation failed: ${e.message}`;
      // A dropped read must not be recorded as a decision, and must not keep
      // a reservation this iteration made before the read failed.
      if (isTransientEvaluationError(e) && headSha) {
        tasks.length = tasksBefore;
        ledger = ledgerBefore;
        const prior = transientEvalCount(ledger, listed.number, headSha);
        if (prior >= TRANSIENT_EVAL_LIMIT) {
          rows.push({ number: listed.number, target: listed.number, head: headSha, state: "needs-human", detail: `${detail} (${prior} transient failures; a maintainer decides)`.slice(0, 300) });
          ctx.failed = true;
        } else {
          ledger = mark(ledger, `${evalMarkPrefix(listed.number, headSha)}${prior + 1}`, ctx.now);
          rows.push({ number: listed.number, target: listed.number, head: headSha, state: "waiting-ci", detail: `${detail}; retrying on the next run without using an attempt (${prior + 1}/${TRANSIENT_EVAL_LIMIT})`.slice(0, 300) });
        }
      } else {
        rows.push({ number: listed.number, target: listed.number, head: headSha, state: "needs-human", detail: detail.slice(0, 300) });
        ctx.failed = true;
      }
    }
  }

  // Configured extra branches (for example a weekly audit fix) are paused, never merged.
  if (ctx.enabled && !production.healthy) {
    for (const p of pausable) {
      await gh.graphql("mutation($id:ID!){disablePullRequestAutoMerge(input:{pullRequestId:$id}){pullRequest{id}}}", { id: p.node_id });
      rows.push({ number: p.number, target: p.number, head: p.head.sha, state: "production-paused", detail: production.reason });
    }
  }

  if (ctx.enabled) {
    ledger = prune(ledger, new Set(originals.map((p) => p.number)), ctx.now);
    if (JSON.stringify(ledger) !== JSON.stringify(state.ledger)) await saveLedger(ctx, issue, state, ledger);
    // Reservations are durable now: a failed dashboard write (writes are never
    // retried) must not throw away the task outputs and strand the attempts.
    try {
      await writeDashboard(ctx, issue, rows, { gaps, production });
    } catch (e) {
      ctx.log(`::warning title=pr-repair::dashboard update failed: ${e.message}`);
    }
  }
  return { tasks, rows, gaps, production };
}

export function dashboard(rows, { gaps, production, runUrl, now }) {
  const esc = (s) => String(s).replace(/\|/g, "\\|").replace(/\n/g, " ");
  return [
    DASHBOARD,
    "## pr-repair status",
    "",
    `Production: ${production.skipped ? esc(production.reason) : production.healthy ? "healthy" : `**paused** (${esc(production.reason)})`}.`,
    `${UPDATED}${now}${runUrl ? ` by [this run](${runUrl})` : ""}.`,
    gaps.length ? `\n**Paid repair and review are paused:** ${gaps.map(esc).join("; ")}.` : "",
    "",
    "| Update | Working PR | Head | State | Detail |",
    "| --- | --- | --- | --- | --- |",
    ...rows.map((r) => `| #${r.number} | #${r.target} | \`${r.head.slice(0, 7)}\` | **${r.state}** | ${esc(r.detail).slice(0, 300)} |`),
    rows.length ? "" : "_No eligible pull requests are open._",
    "",
    "<sub>The ledger comment below is the durable attempt record. Do not edit it.</sub>",
  ].join("\n");
}

async function writeDashboard(ctx, issue, rows, extra) {
  const body = dashboard(rows, { ...extra, runUrl: ctx.runUrl, now: ctx.now });
  if (!issue.number) return ctx.log(`[dry-run] dashboard:\n${body}`);
  // The timestamp line alone never justifies a write.
  const stripStamp = (t) => String(t ?? "").replace(/^Last change: .*$/m, "").replace(/^Updated .*$/m, "");
  if (stripStamp(issue.body) !== stripStamp(body)) await ctx.gh.patch(`/repos/${ctx.repo}/issues/${issue.number}`, { body });
}
