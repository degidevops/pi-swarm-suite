# Audit v0.6.0 → v0.7.0 — findings and resolution

Basis: commit `027c434` (v0.6.0). Each finding lists where it lived, what was wrong,
and how v0.7.0 resolves it (with the test that keeps it resolved). Findings F-1…F-9
come from the full `src/` audit; N-1…N-5 from the v0.6.0 follow-up review.

## Fixed in v0.7.0

### F-1 — Conflict resolution silently discarded work (Critical)
`mergeTeam` resolved conflicts with `git checkout --theirs`, which takes the WHOLE file
from the incoming branch: a task's non-conflicting edits in other parts of the file were
lost, while the report said `merged (conflict resolved)`.
**Resolution:** `mergeTeam` was rewritten as a merge queue (`src/core/merge-queue.ts`).
Branches merge one by one into `swarm/<team>/integration`; a conflict is never auto-resolved —
the branch gets `conflict`, the user's branch is not touched, and the run reports honestly
(`merged` / `skipped(no-branch)` / `rejected(gate)` / `conflict`). Gates run after every
branch; a gate failure rolls the integration branch back and (with `mergePolicy: "stop"`,
the default) stops the queue. The user's branch is only fast-forwarded after the whole
queue passes; if that final update conflicts, the integration branch is kept and named in
the report. Test: Lampiran-D scenario in `test/git.test.ts` (T1's non-conflicting edit must
survive or the queue must report `conflict`) plus the e2e conflict case in `test/e2e.test.ts`.

### F-2 — Reviewer gate was fail-open (High)
`verdict === "unknown"` only added a note; a reviewer that could not run left the task
passing; the reviewer ran with whatever tools its agent file granted.
**Resolution:** `reviewPolicy` config (`strict` default / `advisory`): strict rejects the
attempt when the reviewer gives no verdict or cannot run after one retry. The reviewer is
forced to read-only tools regardless of its agent file (`reviewerBash: true` re-adds bash).
A dirty check (`diffSnapshots` before/after review) fails the attempt if anything changed
during review, and gates are re-run after `postHooks` in case they wrote files.
Tests: `test/e2e.test.ts` "review gate is fail-closed (F-2)" — no-verdict, cannot-run and
review-dirty cases all end in a failed task under strict.

### F-3 — File scopes were not enforced without worktrees (High)
`if (task.scope?.length && wtPath)` meant `worktrees: false` silently skipped scope
enforcement, while the prompt still promised rejection of out-of-scope edits.
**Resolution:** tasks with `files` scopes are now rejected at `create`/`add_task`/run start
when worktrees are off (clear error instead of a false promise). In-scope enforcement keeps
its post-hoc check (now also re-run pre-commit and honouring `scopeAllow` exemptions).
Full tool-level prevention stays future work (see Open items).

### F-4 — Budget was in-memory, USD-only, and all-or-nothing (High)
Restarting pi reset the budget; providers reporting cost 0 (local models) never tripped it;
exceeding a team's budget aborted unrelated jobs.
**Resolution:** the ledger persists every usage event to `.pi/swarm/ledger.jsonl` and
reloads it on startup, so budgets survive restarts and resumes. `budget: { usd, tokens }`
adds a token budget (input+output); `perTask: { usd, tokens, turns, wallSec }` fails a
single team task with `per-task budget exhausted: …` instead of burning retries.
`/swarm reset-cost` purges the persisted file; `/swarm doctor` warns when a USD budget can
never trigger because the provider reports zero cost. Tests: `test/ledger.test.ts`
(6 cases incl. restart) + per-task-budget e2e.

### F-5 — Concurrency was per-call, not global (Medium)
`maxConcurrency` only bounded a single call (delegate batch, team size), so team + workflow
+ delegate running together multiplied processes. Teammates above the cap were silently
dropped. Two sessions could run the same team at once.
**Resolution:** a global semaphore in `Runtime.run()` bounds total in-flight workers across
all modes; extra work queues (and is visible as `N queued` in `/swarm status`). Teammates
above the cap queue and take turns (with an explicit warning at `create`). A team run now
refuses to start when another live pi session is already running it (`running.json` + PID
liveness check). Tests: `test/scheduler.test.ts` (serialise vs parallel, abort-while-queued,
queue-not-drop, cross-session lock).

### F-9 — `createWorktree` force-deleted stale branches (Medium)
A leftover branch from a crashed run was `branch -D`'d even when it held unmerged commits.
**Resolution:** `safeDeleteBranch` only deletes branches that are already merged into the
base; anything else is renamed to `<branch>.orphan-<timestamp>` so nothing unmerged is ever
destroyed (call sites: worktree creation, team task branches, delegate/workflow cleanup).
Test: `test/git.test.ts` (renamed work survives as an orphan branch).

### N-1 — Stale abort timer killed the next resident turn (High)
`RpcWorker.abort()`/`TmuxWorker.abort()` re-checked "is a turn pending" 2.5 s after the
abort — but not WHICH turn. A quick turn followed by a new one was killed by the stale
timer, taking the whole resident down mid-retry.
**Resolution:** the abort timer remembers its target turn and only reaps that one.
Tests: `test/abort-race.test.ts`.

### N-3 — Mail wakes had no limit (Medium)
An idle resident was woken for every question/blocker/review_request; an A↔B loop could
burn budget while nobody watched, and wake turns were only *asked* not to edit files.
**Resolution:** `wake: { maxPerMate: 6, cooldownSec: 30 }` caps mail-wake turns per
teammate per run and spaces them out; further wakes are suppressed with a log event and a
lead alert. Wake turns pass a read-only tool allowlist (enforced when the resident is
started by the wake turn) and a post-wake dirty check alerts the lead when a wake turn
modified the teammate's home worktree. Test: `test/resident.test.ts` "wake control".

### F-8 — Documentation drift (Low)
README said "v0.3.0"/"152 tests"; ROADMAP repeated the stale counts.
**Resolution:** README/ROADMAP rewritten for v0.7.0, hardcoded test counts removed (see CI
badge), and this audit file records the findings.

## Partially addressed

### F-6 — Guarantees uneven across modes (Medium)
`verify` (gates/reviewer/scope) is still team-only; workflow journal keys do not include
repo state, so a resume after code changes replays stale results; a reduce stage runs even
when most fan-out items failed. Tracked as an open roadmap item ("Uniform guarantees
across modes") — delegate/workflow keep their lighter contract documented.

### N-2 — Resident context grows unbounded (Medium)
Wake caps (N-3) and per-task budgets (F-4) bound the *cost* of long-lived residents, but
there is still no recycle/compaction policy (`resident: { maxTasks, maxTokens }` with a
handover summary). Open roadmap item.

### N-5 — Ignored files survive between tasks (Low–Medium)
`git clean` keeps ignored files by design (fast, keeps node_modules). No `cleanIgnored`
option yet — gates that depend on a clean build tree can be fooled by stale artifacts.
Open roadmap item (workstream F, worktree bootstrap).

## Not yet addressed (open, prioritised)

| Item | Why it matters | Where it would live |
|------|----------------|---------------------|
| Worktree bootstrap (`link`/`copy`/`run`, worktree outside the repo) | gates in fresh worktrees are slow or fail without node_modules | `src/core/git.ts`, config |
| Sandbox / env allowlist / tool ceiling | workers inherit the whole environment; `bash` can touch anything | `src/core/child.ts`, config |
| 429/backoff per provider | long fan-outs hit rate limits | scheduler |
| Budget reservation (estimate before launch) | over-shoot by one turn per worker at the boundary | ledger + runtime |
| Merge bisect on integration gate failure | find the offending branch automatically | merge-queue |
| Taskless teammates are never woken | wake requires an existing resident; their mail waits for the next task | team.ts |
| Workflow resume after repo changes | journal keys lack repo state | workflow/journal |

## Verification summary (v0.7.0)

- `npm run check`: typecheck clean, **199 tests pass** (unit, real-git, e2e vs the scripted
  fake pi, scheduler, ledger, abort-race, resident wake, tmux-real when tmux is present).
- Reproduced-then-fixed: N-1 (abort race), F-1 (merge data loss), F-2 (fail-open review),
  F-3 (scope hole), F-4 (budget reset), F-5 (no global cap), F-9 (branch deletion), N-3 (wakes).
- Real-model shakedown was done for v0.6.0 (`nvidia/nemotron-3.5-super-vl-120b-a12b`); the
  v0.7.0 changes are behavioural guards around the same worker paths, but a fresh real-model
  pass is still worthwhile before publishing.
