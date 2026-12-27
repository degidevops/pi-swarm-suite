# Roadmap

## Project Status: Stable (v0.8.0)
The core orchestration engine, multi-agent lifecycle, supervision architecture, and F-1 merge queue integrity are considered **stable and production-ready** for Linux, Termux, and macOS development environments.

All invariants (anti-forkbomb depth caps, least-privilege project roles, transactional git merge queue with rollback, and deadlock-free event-driven supervision) have been formally verified (TLA+/TLC model checker) and empirically validated through automated dogfooding and red-teaming harnesses.

**Next Feature (deferred/if decided):**
- **Kernel-level OS sandbox (optional/postponed)**: Full OS-level container isolation (`bwrap`, `firejail`, or Docker) for untrusted hostile models. In v0.8.0, safety relies on git worktrees, scope glob enforcement, strict environment allowlists (`workerEnv`), and user-checkout touch detection. Full OS sandboxing is intentionally deferred until needed.

## Verification status (be honest about this)
- Typecheck clean; the suite is green in CI (unit, real-git worktree/merge/queue flows, end-to-end runs against a scripted fake `pi` that speaks pi's documented JSON and RPC protocols, scheduler/ledger/wake regression tests; tmux-real runs when tmux is installed).
- Loads in real pi (v1.6.0) in all three roles (parent, teammate child, plain child) and `/swarm` is exposed in real `pi --mode rpc`.
- **Real-model shakedown:** verified against `nvidia/nemotron-3.5-super-vl-120b-a12b` via `pi install ./`. `swarm_delegate`, `swarm_team action=create`, `swarm_team action=run`, git worktrees/commits/merges all work end-to-end with real model traffic.
- **CI approach (2026-12-24):** the real-model one-shot campaign job (`realtest`) was **removed** from `.github/workflows/pi-check.yml`. A one-shot `pi -p` lead blocks inside the foreground `swarm_team run` tool call and cannot be woken (`triggerTurn` only fires for an idle session), so a teammate that needs the lead deadlocks the run until the wall — non-deterministic, and it wastes the whole campaign. **Real-model / supervision testing is done locally in an interactive session** (the lead stays free via background + wake — see `SPEC.md`); CI keeps the deterministic token-free jobs (unit, pi-headless, dogfood, redteam). `scripts/realmodel.mjs` remains for local use; `scripts/report.mjs` + `scripts/propose.mjs` treat a missing `realmodel.json` as optional.

## Done (v0.2.0)
- Shared runtime for all modes; one widget, one skill, unique tool names.
- Steerable RPC workers (live instructions, clean abort/shutdown, auto-cancel of headless extension dialogs).
- Teammate-initiated messaging (`team_message`/`team_inbox`/`team_tasks` inside children) with live delivery via steering; lead inbox.
- Background team/workflow runs with completion notification that wakes the lead; `/swarm jobs`, `/swarm stop <job>`.
- Plan approval (`plan: true`, `approve`/`revise`).
- File-ownership scopes with enforcement + overlap warnings.
- Independent reviewer gate (`reviewer` config) with retry on FAIL.
- Per-item worktrees in workflows; journaled resume incl. branches.
- Tier routing (`tier:` in agent files, auto-cheap for read-only agents).
- Compact tool renderers, `/swarm tasks|log|steer`, per-team event log.

## Done (post-v0.2.0, all verified)
1. ✅ **Real-model shakedown** + CI that runs `npm run check` (`.github/workflows/check.yml`).
2. ✅ **Interactive dashboard TUI** — `src/ui-dashboard.ts` with `/swarm board`: per-worker list (status icons, steerable marker, seconds, last line), background jobs, cost breakdown (per agent), transient status messages, key hints (s=steer, a=abort, r=refresh, q=quit).
3. ✅ **Session-persisted workers** — `sessionDir` wired through `ChildSpec` → `WorkerOptions` → `WorkerInfo` → `run()`; team tasks create `.pi/swarm/teams/<team>/sessions/<taskId>/`; `/swarm tail <team> [taskId]` tails transcripts or lists sessions.
4. ✅ **Conflict-resolution agent** — `src/core/git.ts` adds `createScratchWorktree`, `checkoutTheirs`, `checkoutOurs`, `listUnmerged`, `markResolved`, `resolveWithOurs`, `resolveWithTheirs`, `commitResolution`. `mergeTeam` creates a scratch worktree, resolves conflicts with theirs, commits resolution, merges back into current branch.
5. ✅ **Transcript persistence** — `src/core/transcript.ts`: JSONL per task at `.pi/swarm/teams/<team>/transcripts/<taskId>.jsonl`. Entries for each attempt (output/error), complete (with usage), fail, hook, review failures.
6. ✅ **Dynamic task creation by teammates** — `team_task_add` action + `team_task_request` child tool; creates pending tasks needing plan approval.
7. ✅ **Cross-process attach** — `src/core/attach.ts`: disk-based team/worker/job state + steer commands under `.pi/swarm/attach/teams/<team>/`. `/swarm attach` lists running teams or shows workers/jobs. `/swarm steer` falls back to disk queue for workers not live in this session; `ensureSteerPolling()` (1s interval) applies pending cross-process steer commands.
8. ✅ **Per-agent cost breakdown** — `Ledger.perAgent` Map, `snapshotByAgent()`, `agentCost()`; `/swarm cost` shows breakdown by agent when >1 agent has cost.
9. ✅ **Hooks** — `preHooks`/`postHooks` in `SwarmConfig` and `swarm.json`; run via `runGates` before/after task attempts; transcript entries for hook events.
12. ✅ **Lead-built project roles** — `swarm_agent` (define/list/examples/remove → `<project>/.pi/agents`), `customRolesOnly` (default true: built-ins and global agents are examples, refused by `Runtime.resolveAgent`), inline `role`/`tools` on `swarm_delegate`, agent files re-read on every resolve. Docs: `docs/CUSTOM-AGENTS.md`. Not yet verified with a real model (does the lead call `swarm_agent` before delegating?): run `scripts/realtest-toolchoice.mjs`.
10. ⬜ **Windows** support (gates use the shell; worktree paths untested).
11. ⬜ **Publish**: repository URL (done — https://github.com/degidevops/pi-swarm-suite.git), `pi-package` listing, semver policy, pin minimum pi version after real-model tests.

## Done in v0.7.0 (integrity/resource guards — see `docs/AUDIT-0.6.md`)
1. ✅ **Merge queue** (F-1, F-9) — integration branch, per-branch gates with rollback, no `--theirs`, honest outcomes, user branch updated only at the end; `safeDeleteBranch` never destroys unmerged work.
2. ✅ **Fail-closed review** (F-2) — `reviewPolicy: "strict"` default, read-only reviewer, review-dirty check, last-mile gate after postHooks.
3. ✅ **Scope honesty** (F-3) — scoped tasks require worktrees; pre-commit scope re-check; `scopeAllow` exemptions.
4. ✅ **Persistent ledger + tiered budgets** (F-4) — `.pi/swarm/ledger.jsonl`, token budget, `perTask` usd/tokens/turns/wallSec, doctor warning for zero-cost providers.
5. ✅ **Global scheduler** (F-5) — one semaphore across all modes, queued teammates instead of dropped, `N queued` in status, cross-session team lock.
6. ✅ **Wake control** (N-3) — `wake.maxPerMate`/`cooldownSec`, suppression alert, read-only wake turns + post-wake dirty check.
7. ✅ **Stale abort timer** (N-1) — abort only reaps the turn it targeted.
8. ✅ **Doc drift** (F-8) — README/ROADMAP synced, hardcoded test counts removed, `docs/AUDIT-0.6.md` added.

## Done in v0.8.0 (see `docs/PROPOSAL-v0.8.md` for the full findings → fixes mapping)
1. ✅ **Default reviewer** (RT-L1) — `reviewPolicy: "strict"` with no `reviewer` set now runs a built-in read-only default reviewer (`Runtime.defaultReviewer()`), logged as `review_default` and shown by `/swarm doctor`; `reviewPolicy: "advisory"` explicitly disables.
2. ✅ **Strict verdict parsing** (RT-12) — only a standalone final line `VERDICT: PASS|FAIL` counts; prompt and docs updated.
3. ✅ **Rename + self-commit detection** (RT-07, RT-08) — task base SHA recorded at task start; scope/review/gates compare `base..HEAD` + dirty tree (`changedPathsSince`/`commitsSince`/`diffTextSince`, `--no-renames` so both rename paths are checked); self-commits fail with `why=self-commit`.
4. ✅ **Symlink + task-id guards** (RT-14, RT-15) — `swarm_agent` define/remove refuse symlinks (lstat + realpath containment, `wx` create unless `overwrite`); `TaskStore` ids must be `/^\d+$/`.
5. ✅ **Merge ignores swarm-owned dirt** (DF-07) — `mergeTeam` and the run warning use `dirtyPaths(root, [".pi/swarm/", ".pi/agents/"])`; real dirt still rejects the merge. `ensureExcluded` now also runs with `worktrees:false`.
6. ✅ **Headless tmux fix** (DF-06) — `TmuxWorker` keeps the poll timer referenced while a turn is pending, unrefs only idle residents; covered by dogfood DF-06.
7. ✅ **Worker env allowlist** (RT-16) — children get safe vars + `PI_*` + `LC_*`/`LANG` + `*_API_KEY` only; `workerEnv.allow`/`deny` in `swarm.json` extends it (deny wins). Documented that worktrees are NOT a filesystem sandbox (RT-09/RT-10).
8. ✅ **Informative review errors** (RT-L2) — transcript `review` entry records why the review failed (no output / no verdict line / error, truncated). RT-L3 resume determinism was already covered by `test/e2e.test.ts:278`.
9. ✅ **Watchdog probe note** (RT-L4) — a quiet worker is probed (`get_state`) before the warning/alert, and the probe result is included in the message.
10. ✅ **User-checkout detection** (RT-09/RT-10 mitigation, detection only) — `runTeam` snapshots the user's HEAD + dirt (outside `.pi/swarm/`, `.pi/agents/`) and fails the task with `why=user-checkout` plus a lead alert when a worker moved it. Prevention still needs a real sandbox.

## v0.8 proposal
Hasil dog-food + red-team dengan model nyata (v0.7.0) dirangkum di
[`docs/PROPOSAL-v0.8.md`](PROPOSAL-v0.8.md) — 4 temuan live (RT-L1…L4) + 10 temuan
scripted (DF-06/07, RT-07…16); **semua item rencana v0.8 sudah diimplementasikan di v0.8.0**
(lihat "Done in v0.8.0" di atas). Suite scripted: `node scripts/dogfood.mjs` 7/7 PASS,
`node scripts/redteam.mjs` 19 PASS + 2 KNOWN (RT-09/RT-10 — mitigasi deteksi, belum sandbox).

## Done in AUDIT-0.8-realmodel (all 4 batches shipped)

Based on real-model campaign evidence (CI runs 47979328632, 48718900362, 50721277844, 50731294110, 50733345765, 50737456275) with models inkling-2-small and qwen4-35b-a3b. Full findings: `docs/AUDIT-0.8-realmodel.md`.

1. ✅ **Batch 1** (`7729f18`): Teachable argument errors + normaliser recovery — `swarm_agent` define errors name received keys + retry example (H-1/M-1); workflow `role` disambiguated as agent-name vs system-prompt (M-2); top-level `items` recovery into fanout stage (R-DF-04); team top-level `description` alias (L-2).
2. ✅ **Batch 2** (`5b638e2`): Loop guards + prompt guidance — lead-side circuit breaker aborts after 4 identical errors (H-2); worker-side `monitor.maxRepeats` stalls on repeated tool errors; prompt Rules += anti-loop bullets + role-form guidance (M-3); inline `systemPrompt` in team/workflow snippets (L-1).
3. ✅ **Batch 3** (`fb85721`): Budget semantics + rate-limit backoff — per-worker budget abort instead of global `abortAll` (M-4); `budget.turns`/`wallSec` now enforced; rate-limit 429 classification + exponential backoff before team retry (H-3); honest real-model verdicts with `diedOnProvider` distinction (H-4).
4. ✅ **Batch 4** (`1998499`): Harness correctness — idle watchdog skips kill when tool call in flight (R-DF-02 false-positive fix); tool-storm cap; retry events captured in evidence (H-5); settings.json retry config; `--only` validation; env-value warnings; cooldown after rate-limit death.

**Result**: CI run 50737456275 (commit `1998499`): 9 PASS · 1 FAIL · 0 BREACH · 1 ERROR. Remaining R-DF-04 (ERROR, 900s timeout — model doesn't stop after workflow completes) and R-DF-05 (FAIL — model runs team in background without waiting) are model-behaviour limitations, not harness bugs.

## Open (v0.8+ candidates, roughly in order)
1. ✅ **Resident hygiene** (N-2) — `resident: { maxTasks, maxTokens, recycleOn }` in `swarm.json` (off by default): `src/core/hygiene.ts` (`needsRecycle` + `buildHandover`, unit-tested in `test/hygiene.test.ts`); `Runtime` tracks per-key task/token stats, recycles the worker when a threshold is hit, and prefixes the next task with a bounded handover summary (last 3 task outputs, ≤4000 chars). Remaining: session per turn for `/swarm tail` (N-4).
2. ⬜ **Uniform guarantees across modes** (F-6) — `verify: { gates, reviewer, scope }` for delegate/workflow; workflow journal keys include repo state; `onFanoutFailure` policy.
3. ⬜ **Worktree bootstrap** (F-7, N-5) — `worktreeSetup` link/copy/run, worktree root outside the repo, `cleanIgnored`.
4. ⬜ **Sandbox** (I, sisa dari RT-09/RT-10/16) — env allowlist sudah ada (v0.8.0); yang masih kurang: tool ceiling per role, path jail for child tools, secret scan on diff, optional bwrap/firejail/docker with honest `doctor` reporting. Deteksi perubahan checkout user sudah ada; pencegahan penuh butuh sandbox.
5. ⬜ **Provider backoff** (E follow-up) — per-provider limits, 429/5xx exponential backoff with jitter.
6. ⬜ **Budget reservation** (D follow-up) — estimate before launch from the ledger's own history.
7. ⬜ **Merge bisect** — when an integration gate fails after N branches, bisect the queue.
8. ⬜ **Wake for taskless teammates** — wake currently requires an existing resident.
9. ⬜ **Evidence ledger** (differentiator) — machine-checkable proof per task (gate commands, exit codes, diff hash, reviewer verdict + model) rendered in `/swarm tasks`.
10. ✅ **Fail-fast tool-error loop guard** (AUDIT-0.8 H-2) — lead-side circuit breaker (`src/core/loopguard.ts`): after 4 identical tool errors in a row, `ctx.abort()` + actionable `CIRCUIT OPEN` message. Worker-side: `monitor.maxRepeats` (default 4, 0 disables) — `ActivityTracker` counts consecutive identical tool errors, `assess()` returns stalled. Both tested (`test/loopguard.test.ts`, `test/monitor.test.ts`). Evidence: CI run 47979328632 showed 80 rejected `swarm_agent` calls; circuit breaker now fires at 4th repeat.

## Deliberately not built
- Arbitrary-code workflow scripts (like `.dwf.ts`): workflows are declarative JSON so a model-written plan cannot execute code. Revisit only with sandboxing.
- Auto-merge: merging stays a human decision.