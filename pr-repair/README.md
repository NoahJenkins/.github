# pr-repair

Shared repair, review, and merge controller for automated dependency pull
requests. Consumers keep a thin caller workflow and an explicit policy file; the
engine lives here once.

```text
CI fails on a Dependabot PR (or review finds a blocker)
  │
  ├─ trusted runtime-contract sync (free, no model)       ─┐
  └─ bounded model repair (reserved in the ledger first)  ─┤
                                                            ▼
     admission (scope, image identity, requested targets, contract)
                                                            ▼
     isolated candidate checks (credential-free containers)
                                                            ▼
     authenticated publication: App commit on pr-repair/<n>, replacement PR
                                                            ▼
     fresh required CI ─▶ independent review (exact head + base) ─▶ optional Codex
                                                            ▼
     obsolete agent threads resolved ─▶ production interlock ─▶ approval per policy
                                                            ▼
     native auto-merge (or a direct merge once mergeable), bound to the head ─▶ existing release workflow
                                                            ▼
     original closed only if its head still matches the replacement's root
```

Failed checks or blocking findings on the replacement re-enter repair within
the same budget. An empty proposal (`the repair proposal changes nothing`)
spends that attempt and the next one is reserved, up to
`repair.limits.repairPerPr` (Metriks sets 3). The next attempt is told that
the previous proposal changed nothing and, when the failure names them, which
paths fell outside the editable list, so the model can fix the cause in a
path it may edit. `needs-human` waits until that budget is used. A transient
evaluation or network failure (`fetch failed`, HTTP 429 or 5xx) spends no
attempt: that head is retried on the next scheduled run, up to 3 times, and
only then goes to `needs-human`. An independent review stays current while the default branch
only changes files the replacement does not change and not the policy file;
otherwise, or when that cannot be shown completely, it is redone. Every update
pull request always shows one named state: on its `pr-repair` check run
(neutral when out of scope, so it never blocks another workflow's merge), on
the `pr-repair status` issue, and in the run summary.

`merge.originals` and `review.originals` are `true`, `false`, or `"major"`.
`true` covers every eligible original. `"major"` covers only a semver major
(`eligibility.kind === "major"`): a minor or patch stays on
`waiting-merge-path` for the repository's existing workflow, and pr-repair
does not review it. [`examples/pr-repair.json`](../examples/pr-repair.json) is
that shape for a small Next.js site (npm, merge majors only).

When `review.requireCodex` is true, an original this policy is about to merge
is held at `waiting-review` until Codex passes on that exact head. The request
is the one used for a replacement: the approver token when plan has one,
otherwise the App token. A pass on an older head does not count, and a new
head asks again. A Codex error goes to `needs-human`. Codex findings use the
same bounds as a replacement: a repair when a finding is in a file the model
may edit (or names no file), `needs-human` when every finding is in a file it
may not edit, and the same attempt budget after that. With `requireCodex`
false, the original merges as before.

Where protection requires an up-to-date branch and pr-repair merges originals,
a behind original is rebased by asking the update bot (with the approver token)
or, without one, by the App updating the branch from the default branch once
per head. That refresh runs only for originals this policy merges, so a minor
under `"major"` is left to the other workflow. Dependabot stops rebasing a branch someone else pushed to, so a
refreshed original that later conflicts goes to a maintainer (`@dependabot
recreate`). Without the approver token, a conflict waits for Dependabot to
rebase it only where `.github/dependabot.yml` lets it: when every entry for the
update's ecosystem sets `rebase-strategy: disabled` (RooferChat), the conflict
goes to a maintainer (`@dependabot rebase`) instead.

| State | Meaning |
| --- | --- |
| `waiting-ci` / `waiting-review` | Evidence for the current head is not in yet. |
| `repairing` / `reviewing` | An attempt is reserved and in flight. |
| `missing-configuration` | Paid work is paused; the detail names what is missing. Nothing was reserved. |
| `unsupported-scope` | Outside this repository's policy (ecosystem, update type, file count, contract drift). |
| `conflict` | A merge conflict; the update bot is asked to rebase once per head. |
| `exhausted` | The bounded budget is used. A maintainer decides. |
| `production-paused` | Production evidence is unhealthy or unreadable; queued merges are disabled. |
| `needs-human` | Foreign commits, human or current-head threads, repeated interruptions, a Codex error, review findings only in files repair may not edit, repair attempts used up after a proposal that changed nothing, repeated transient evaluation failures, or a failure at a declared environment check. |
| `waiting-merge-path` | Green original; the repository's existing workflow merges it. |
| `queued-merge` | Native auto-merge is queued for the validated head. |
| `resolved` | The replacement merged and the original closed. |

## Finding stuck updates

Originals in a blocked state carry the `needs-human` label. Filter with
`is:open is:pr label:needs-human`. The states are `needs-human`, `exhausted`,
`conflict`, `missing-configuration`, `production-paused`, and
`unsupported-scope` when the update's ecosystem is one `eligibility.updates`
lists. An update outside the policy is left unlabeled, and pr-repair makes no
label request for it.

The label is removed when that state clears or the update resolves, including
`queued-merge` and `resolved`. pr-repair creates the label once when the
repository does not have it. It posts no comment and mentions nobody. When the
label is already correct it makes no label request. Adding and removing it
uses the Issues permission the controller App already has.

## Eligibility

- Originals: open, same-repository pull requests from a bot listed in
  `eligibility.authors` (default `dependabot[bot]`), targeting the default branch,
  in an ecosystem the policy lists, with every commit a verified commit by that
  bot. The one exception is the controller App's update-branch merge, and only
  when it is provably harmless: committed by GitHub (`web-flow`), its second
  parent already on the default branch, no bot commit after it, the default
  branch has not touched the bot's files, and the head tree is exactly that
  default-branch commit plus the bot's own changes (every path, blob, and
  mode). An App commit that cannot be proven sound goes to a maintainer. `non-major` ecosystems reject majors unless `securityMajors` is set and
  the body says it is a security fix. Compose image updates are `docker_compose`
  (`all` or `non-major`), the same as `docker`. Dependabot's branch is
  `dependabot/docker_compose/…`, and the label and package manager are
  `docker_compose`; dependabot.yml spells the ecosystem `docker-compose`.
- Replacements: the controller App's own pull request on `pr-repair/<n>` whose
  body carries its provenance and whose commits are all verified App or bot
  commits. Anyone else pushing removes its eligibility.
- Human-authored pull requests are never repaired, approved, resolved, or merged.
  The policy refuses non-bot authors.

## Isolation

| Job | Credential | Untrusted input | Executes candidate code |
| --- | --- | --- | --- |
| plan | controller App token (+ optional approver token) | PR metadata only | no |
| prepare | read-only `GITHUB_TOKEN` | files, sanitized logs | no |
| infer | provider credential only | curated bundle (read-only tool) | no |
| validate | read-only `GITHUB_TOKEN` (never passed to containers) | candidate tree | yes, in containers: `--cap-drop=ALL`, `no-new-privileges`, the runner's own non-root uid, no Docker socket, no host mounts except a copy, checks on `--network=none` |
| publish | controller App token | sealed artifacts | no |

- The caller runs only on `workflow_run`, `schedule`, and `workflow_dispatch` for
  the default branch. `pull_request` runs only the credential-free `contract`
  job. Nothing uses `pull_request_target`.
- Model output is data. It never runs and is never trusted: admission rejects
  protected paths (workflows, instructions, tests, migrations, lockfiles,
  `.npmrc`, the policy itself), changes to Docker `FROM` lines and Compose
  `image:` pins, added or removed dependencies, non-registry versions, and any
  candidate that drops a requested
  version, image, action pin, or lockfile-only resolution.
- The lockfile is regenerated by the policy's command with scripts disabled,
  snapshotted, and must be unchanged after the candidate's checks.
- The publisher re-admits the validated files against the authenticated head
  before writing, and re-checks head and base immediately before the commit.

## Runtime contract

`runtimes[]` declares where each runtime version lives. When an update moves a
digest-pinned image (`FROM image:tag@sha256:…`) or a Compose `image:` pin,
trusted code rewrites every declared field and the candidate must have no field
left on the old value.

```json
{
  "name": "bun",
  "image": "oven/bun",
  "versionPattern": "^(?<version>\\d+\\.\\d+\\.\\d+)",
  "fields": [
    { "files": ["scripts/ops/smoke-api-docker.sh"], "template": "'{version}'" },
    { "files": ["scripts/safety/*.sh"], "template": "{imageRef}" },
    { "files": ["AGENTS.md", "docs/*.md"], "template": "Bun {version}", "optional": true }
  ]
}
```

Compose files are image pins too. Dependabot's `docker-compose` updates
rewrite `image: repo:tag@sha256:digest` and `image: repo:tag` in `compose*.y*ml`
and `docker-compose*.y*ml` (`compose.yaml`, `docker-compose.yml`,
`compose.calendar.yaml`, `docker-compose.override.yml`). Those pins are read
the same way as `FROM` lines. A field whose template is `{imageRef}` rewrites
the matching pin the way it rewrites `FROM {imageRef}`, and leaves every other
`image:` line in the file alone. A digest-only local pin (`image: sha256:…`)
is not a registry tag and is not rewritten. List the Compose files on
`fields[].files`.

Set `"majors": "maintainer"` on a runtime whose major versions also live
outside the repository (for example preinstalled on a CI runner image): its
major moves are reported as `unsupported-scope` for a maintainer, while minor
and patch moves still sync.

Placeholders: `{major}`, `{minor}` (major.minor), `{version}`, `{tag}`,
`{imageRef}` (`image:tag@sha256:digest`, or `image:tag` when the Compose pin
has no digest). When a tag carries only a major
(`node:25-bookworm-slim`) but the repository asserts an exact version, set
`"versionFromImageEnv": "NODE_VERSION"`: the exact version is read from the
digest-pinned image's own config through the registry (Docker Hub), verified
against the digest byte for byte, and must agree with the tag's major. Nothing
is pulled or run. Matches are whole tokens: `Node 24`
never rewrites `Node 24.19.0`. A required field that holds neither value, or a
field that needs more precision than the tag provides, stops the work as
`unsupported-scope`. The `contract` job checks the contract holds at rest on
every policy change.

The sync never weakens an assertion: an exact `== '1.4.0'` check becomes an
exact `== '1.4.4'` check. Lines the contract does not name (for example a
`corepack enable` that a new Node major removed) are left to bounded model
repair within `repair.editable`, and the result must still pass the checks.

## Ledger and budgets

The controller App keeps one comment on the `pr-repair status` issue it opens.
Each reservation records the pull request, exact head and base, kind,
transport, and model before any spend. Attempts are never refunded: a failed,
expired, or interrupted attempt stays consumed, including after a provider or
model change. `legacy.attemptChecks` imports attempts a previous controller
recorded as check runs. An attempt stuck in `publishing` is published only if
the branch head carries its `PR-Repair-Nonce`; otherwise it fails. Ambiguous
writes are never replayed.

Default limits (`repair.limits`): 2 repairs and 4 reviews per original, 1
trusted sync per head, 6 model tasks per UTC day, and 60 model tasks in any
rolling 30 days (`monthlyModelTasks`, an integer from 1 to 500). That count
is every repair and review reservation, including failed and expired ones.
Trusted syncs do not count, and entries older than 30 days do not count.
When the window is full, `reserve` refuses the task and the pull request
shows `exhausted` with detail `monthly model budget used; resumes YYYY-MM-DD`
(UTC), the day the oldest counted reservation ages out. The cap keeps a full
window inside the ledger comment's 60 KB limit.

## Inference

Provider and model are explicit policy values. Nothing defaults.

The one transport, `openai-compatible`, calls chat completions at
`inference.endpoint` (for example Vercel AI Gateway,
`https://ai-gateway.vercel.sh/v1`) with one read-only tool over the curated
data. On Vercel AI Gateway it asks for automatic prefix caching, because each
tool round re-sends the growing conversation; cached reads are recorded in the
usage. The model never runs anything; its final answer is parsed as data. An
answer that is not JSON gets one correction request inside the same attempt
and the same budget: with `maxCalls` above 2, the answer is due one call early
so that the correction always fits.

A review also reads `evidence/required-checks.json`, the result of each
required check on the head under review. A dependency whose declared peer or
engine range excludes the new version does not block a review by itself when
every required check succeeded; a concrete failure those checks would not
catch still does.

`inference.model` is one model id, or `{"repair": "...", "review": "..."}` so a
different model family reviews each repair. Each ledger reservation records the
model it used.

`inference.budget` caps model calls per task and output tokens.
`inference.budget.maxAiCredits` is reserved and is not enforced: nothing reads
it. Spend stops at `maxCalls`, `maxOutputTokens`, the daily task cap, and
`repair.limits.monthlyModelTasks`. If the
transport, model, budget, endpoint, or credential is missing, the plan reports
`missing-configuration` and reserves nothing. The credential's presence comes
from the credential-only `preflight` job.

## Use it

1. Install a controller GitHub App on the repository with Actions, Checks,
   Contents, Issues, Pull requests, and Workflows write. Store its id as a
   variable and its private key in the controller environment.
2. Put the provider credential in a separate inference environment.
3. Add `.github/pr-repair.json` (keys below; [`examples/pr-repair.json`](../examples/pr-repair.json) is a small Next.js site that merges npm majors only) and copy
   [`examples/pr-repair.yml`](../examples/pr-repair.yml), pinning `@<full sha> # vX.Y.Z`
   (Dependabot keeps it current; see the repository README).
4. Merge the caller. It reports status only until `PR_REPAIR_ENABLED` (or the
   caller's equivalent variable) is `true`.
5. Disable any other controller for the same pull requests first. The caller
   passes `exclusive-active: true` while one is enabled, and pr-repair holds off.
   List its workflow files in `exclusive-workflows` as well: pr-repair then also
   waits until none of them has a queued or running run, whatever concurrency
   group they use, so a handoff or rollback never overlaps an in-flight run.

### Environment checks

Some failures no edit in the pull request can fix. In Metriks #195 an npm group
moved Playwright to 1.65.0 while the Dell runner image pinned 1.64.1; the
`browser e2e` step `verify preinstalled browser version` failed, and a paid
repair proposed nothing. Declare such a step:

```json
"ci": {
  "requiredChecks": ["verify", "browser e2e"],
  "environmentChecks": [
    { "check": "browser e2e", "step": "verify preinstalled browser version",
      "reason": "the Dell runner image pins Playwright; rebuild it in NoahJenkins/homelab first" }
  ]
}
```

`check` must be a required check; `check` and `step` match exactly. A
`reason` may not contain control characters or an `@` (it is shown on pull
requests and must not notify anyone). When every required check on the head
has finished and every failed one stopped first at a declared step, the pull
request goes to `needs-human` with the reason, before any reservation or
model call. While another required check is still pending, pr-repair waits.

Each check is judged by its latest run's first failing step (from the
Actions job's step metadata, never its log), so a later `if: failure()`
diagnostics or cleanup step that fails as a consequence does not count. Any
other failing check or step, or unreadable job metadata, follows the normal
path. A declared step must not be `continue-on-error`: GitHub reports such a
step's conclusion as `success`, so it would never match, and a failure after
it is ordinary evidence. An advisory `continue-on-error` step before it is
harmless; if GitHub ever reports one as a failure, it is the first failing
step and the normal path follows.

The environment verdict deliberately skips the free re-run that other
failures get. A pool that mixes runners could pass on a re-run, but the
step failed for a declared environmental reason, and an automatic re-run
would only hide that. A maintainer re-runs the checks once the environment
is fixed (or to try another runner).

The policy is read from the default branch, but step names come from the
workflow that ran, which a pull request can edit. A pull request that renames
a failing step can only send itself to a maintainer; it cannot gain a repair,
review, or merge.

### Policy keys

| Key | Purpose |
| --- | --- |
| `ci.requiredChecks`, `ci.checkAppId` | Required check names and their publishing app (GitHub Actions `15368`). |
| `ci.environmentChecks` | `[{check, step, reason}]`: a step of a required check that tests the CI environment, not the change (for example a runner image's pinned tool version). See below. |
| `eligibility.updates` | `{ecosystem: "all" \| "non-major"}`. Unlisted ecosystems are out of scope. Compose is `docker_compose` (branch `dependabot/docker_compose/…`; `package-ecosystem: docker-compose` in dependabot.yml). |
| `eligibility.authors`, `securityMajors`, `maxChangedFiles` | Bot authors, security-major exception, file cap. |
| `repair.editable`, `repair.protected`, `repair.context` | Model-editable globs; extra protected globs; extra context for the model. |
| `repair.maxFiles`, `maxBytes`, `limits` | Proposal size and attempt budgets. `limits.monthlyModelTasks` (default 60, max 500) is the 30-day model-task cap. |
| `runtimes[]` | Runtime contract (above). |
| `validation.image` | Digest-pinned image, or `runtime:<name>` to validate on the requested runtime. |
| `validation.setup`, `lockfile`, `install`, `commands`, `dockerBuilds`, `env` | Trusted setup (image build), lockfile regeneration, install, checks (`--network=none`), image builds, plain env. |
| `inference.*` | Transport (`openai-compatible`), model (one id or `{repair, review}`), endpoint, budget. `budget.maxAiCredits` is reserved and not enforced. |
| `review.requireCodex`, `agentLogins`, `originals` | Codex signoff for every pull request pr-repair merges, including a green original, on that exact head. Agent logins whose obsolete threads may be resolved. Whether originals are reviewed: `true`, `false`, or `"major"` (a semver major only). A passing review is required before that original merges; a failing one reserves another review instead of merging. Codex, when required, is still required after that review. |
| `merge.originals` | `true`, `false`, or `"major"`. `"major"` merges a green original only when the update is a semver major; anything else stays on `waiting-merge-path`. |
| `merge.approve` | `none`, `app`, or `approver-token` (the caller passes the approver token to plan only). |
| `merge.production` | `none`, `deployments` (`environment`, `creatorId`), or `workflow-run` (`workflow`, `requiredJobs`, `requiredSteps`, `promotedRef`). |
| `merge.pauseBranches` | Extra same-repository branches whose queued auto-merge pauses with production. |
| `legacy.attemptChecks` | Previous controller attempt check runs to count. |

## Develop

```sh
npm test                                   # unit and end-to-end tests over a fake GitHub
RUNNER_TEMP=$PWD/.test-tmp PR_REPAIR_DOCKER_TESTS=1 node --test pr-repair/test/docker.test.mjs
```

Dry-run a live repository (reads only; every write is logged):

```sh
PR_REPAIR_MODE=plan PR_REPAIR_DRY_RUN=1 PR_REPAIR_ENABLED=true GITHUB_REPOSITORY=<owner/repo> \
  PR_REPAIR_TOKEN="$(gh auth token)" PR_REPAIR_APP_ID=<id> PR_REPAIR_APP_SLUG=<slug> \
  node pr-repair/src/main.mjs
```
