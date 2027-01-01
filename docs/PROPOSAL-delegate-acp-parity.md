# Proposal — ACP-parity for `swarm_delegate`

> **STATUS: Implemented and verified locally. Not released.**
> Basis: commit `6985c54`. Reference behaviour: `acp_delegate` in billion-context v0.1.219
> (behavioural parity only; no code copied). Research basis: MetaGen / SERO (EMNLP 2026 Findings),
> TDAG (Neural Networks 2025), AutoAgents (IJCAI 2024), Claude Code subagents docs, Anthropic
> "How we built our multi-agent research system" (2025-06).

## 1. Goal and non-goals

**Goal:** bring all nine advantages of `acp_delegate` into `swarm_delegate` and the shared `Runtime`,
while keeping the swarm advantages (git worktrees + branches, batch `tasks[]`, `chain`, persistent
ledger budget, team/workflow/gate/review/merge).

**Non-goals:**
- Team and workflow workers retain their role policy and do not gain nested delegation.
- No copying of ACP tools (`compress`, `decompress`, `search_context`, `acp_status`).
- No auto-merge of delegate branches; no change to budget/ledger accounting.

## 2. Parity matrix (ACP advantage → swarm target)

| # | `acp_delegate` advantage | Target in `swarm_delegate` |
|---|---|---|
| 1 | Background async run + automatic notification | `async` default in interactive sessions; auto-downgrade to sync in print/json; notification via existing wake path |
| 2 | Per-run `wait` / `cancel` + queue | `swarm_delegate_wait`, `swarm_delegate_cancel`; queue via existing `Runtime` semaphore |
| 3 | `resumeFrom` on failed/cancelled run | new `runId`, copies `session.jsonl`, optional `task` as extra guidance |
| 4 | `<runId>.out` + `<runId>.activity` + read-suppression | `.pi/swarm/delegate/<runId>/{out.md,activity.jsonl,session.jsonl,status.json}`; `notifyIfRead: "skip"` |
| 5 | Per-call controls (`thinkingLevel`, `cwd`, `timeoutMinutes`, `showThinking`) | per-call params on `swarm_delegate` (and `swarm_delegate_wait` timeout) |
| 6 | Granular watchdogs (idle / sync / async / EOF / settled grace) | `delegate` config block with ACP defaults |
| 7 | Ready-to-use built-in roles + per-role defaults | hybrid resolution: project role > inline > 5 built-in fallbacks (delegate only) |
| 8 | Multi-level nesting (`maxDepth`) | delegate-only nesting, `PI_SWARM_DEPTH` + `PI_SWARM_DELEGATE_MAX_DEPTH` (default 2) |
| 9 | Run-centric UX (`/acp-fleet`) | `/swarm fleet` subcommand, no default shortcut |

## 3. Decisions

| ID | Decision | Rationale |
|---|---|---|
| D1 | Scope = `swarm_delegate` + shared `Runtime` | All nine advantages are delegate-level; team/workflow already have background + journal |
| D2 | Async default in interactive sessions; auto-downgrade to sync in print/json (`ctx` non-interactive) or `async: false` | Full ACP parity without losing one-shot results |
| D3 | Hybrid role resolution: project `.pi/agents/<name>.md` > inline (`role` + `tools`) > 5 built-in fallbacks (`reviewer`, `researcher`, `planner`, `oracle` = `read,bash,grep,find,ls`; `worker` = `read,edit,write,bash`) > error. Global user agents stay refused. Prompt section states priority rules + handoff contract (objective, boundaries, output format) | Evidence: fixed-only loses adaptivity (TDAG, MetaGen, AutoAgents); unbounded generation causes role drift (SERO, Symphony); production converged on built-in + custom override (Claude Code) |
| D4 | Delegate-only nesting, depth `1..maxDepth-1` (default 2), env `PI_SWARM_DEPTH` + `PI_SWARM_DELEGATE_MAX_DEPTH`; children get only `swarm_delegate`, `swarm_delegate_wait`, `swarm_delegate_cancel` (+ teammate tools when relevant) | Parity with ACP `maxDepth`, bounded runaway risk |
| D5 | Artifacts under `.pi/swarm/delegate/<runId>/` (`session.jsonl`, `out.md`, `activity.jsonl`, `status.json`), prune keep=20 | Invariant 7 (state only under `.pi/swarm/`); session must survive restarts for `resumeFrom` |
| D6 | New tools `swarm_delegate_wait({ runId, timeoutSec? })` (default 10s, max 300s, dedupe if already notified) and `swarm_delegate_cancel({ runId })`; structured notification `customType: "swarm:delegate-notification"` via existing wake path; recovery notice for undelivered results | Parity with ACP; `swarm_*` naming (invariant 1); reuse `notifyJob`/`notifyAlert` delivery |
| D7 | Config block `delegate` in `.pi/swarm.json` (trusted projects only): `{ idleTimeoutMin: 5, asyncTimeoutMin: 30, syncTimeoutMin: 5, maxDepth: 2, notifyIfRead: "skip" }`; per-call `timeoutMinutes` (max 1440), `thinkingLevel` (default inherit), `cwd`, `showThinking` (default false). No `PI_SWARM_DELEGATE_*` env except depth | Config + args suffice; env only where children need it (depth) |
| D8 | `/swarm fleet` subcommand without default shortcut; `delegate.fleetShortcut` default `""` | `ctrl+alt+d` is billion-context's default — avoid collision |

### Defaults for remaining items

- **`resumeFrom`**: only for runs whose status is `failed` or `cancelled` (never running/queued); requires `session.jsonl`; creates a new `runId`, copies the session file, optional `task` becomes "Additional guidance for this attempt".
- **Batch async**: one `runId` per call covers the whole `tasks[]` batch; `wait` waits for all tasks (or timeout); `cancel` cancels the whole batch; no per-task handle in this iteration. `chain` runs inside the same background batch.
- **Queueing**: uses the existing `Runtime` global semaphore (`maxConcurrency`); queued runs are cancellable.
- **Inline preview**: output stays truncated at 6000 chars per task + references `out.md`; `activity.jsonl` records tool calls/outputs (plus thinking when `showThinking: true`).
- **Notification delivery**: `pi.sendMessage(..., { triggerTurn: true, deliverAs: "followUp" })` — repo convention (`notifyJob`/`notifyAlert`), not ACP's `steer`.
- **Built-in prompts**: reuse existing built-in definitions in `src/core/agents.ts` with the fixed toolsets above; no project role files created.

## 4. Design

### 4.1 Run model and storage

```
.pi/swarm/delegate/<runId>/
  session.jsonl   # one task; batches use session-<task-index>.jsonl (copied on resume)
  out.md          # final per-task output + footer (cost, tokens, branches)
  activity.jsonl  # { ts, type: "tool"|"output"|"thinking"|"event", ... }
  status.json     # { runId, status, startedAt, endedAt, results, artifacts }
```

- `status`: `queued | running | ok | failed | cancelled`.
- Registry: in-process `Map<runId, DelegateRun>` in a new module `src/core/delegate-runs.ts`, plus disk read for `/swarm fleet` and cross-session inspection.
- Prune: reuse the `pruneOldRuns` pattern (`keep = 20`).

### 4.2 Async execution and notifications

- `swarm_delegate` gains `async?: boolean`. Interactive default `true`; non-interactive (`ctx` has no UI / print / json) forces sync.
- Async path: validate tasks, create run dir, start `runOne`/`chain` inside a detached promise (tracked by the registry), return immediately with `runId` + artifact paths.
- On settle: write `out.md` + `status.json`, emit `onDelegateDone(run)`; `index.ts` forwards it as `pi.sendMessage({ customType: "swarm:delegate-notification", content, display: true, details: { runId, status, results, artifacts } }, { triggerTurn: true, deliverAs: "followUp" })`.
- If the send throws, queue a recovery notice: `"⚠️ Recovery notice: N earlier delegate result(s) never reached you…"` delivered on the next turn/idle flush.
- `notifyIfRead: "skip"`: suppress the notification when the lead has read `out.md` after the run finished (mtime vs `readAt` tracked by the extension when the `read` tool touches the file).
- Abort: `swarm_delegate_cancel` and session shutdown abort the batch signal; partial artifacts are kept.

### 4.3 `wait` / `cancel` tools

```ts
swarm_delegate_wait({ runId: string, timeoutSec?: number })   // default 10s, max 300s
swarm_delegate_cancel({ runId: string })
```

- `wait` blocks until the run settles or the timeout elapses; returns the same text shape as a sync `swarm_delegate` result; if the notification was already delivered, returns a dedupe notice with the artifact paths.
- `cancel`: SIGTERM via the run's `AbortSignal`; queued runs are cancelled before start; artifacts kept; message suggests `resumeFrom`.

### 4.4 `resumeFrom`

- New `runId`; copy `.pi/swarm/delegate/<old>/session.jsonl` into the new run dir; pass `--session` to the worker via `Runtime` (extend `RunOptions` with a concrete `sessionFile` or reuse `sessionDir` + fixed name).
- Only when the old run is `failed`/`cancelled` and the session file exists; otherwise throw with the reason.
- `task` optional: when present, append `"\n\nAdditional guidance for this attempt:\n" + task` to the resume instruction.

### 4.5 Per-call controls and config

`swarm_delegate` params add: `async`, `timeoutMinutes` (max 1440), `thinkingLevel` (`off|minimal|low|medium|high|xhigh|max`), `cwd`, `showThinking`, `resumeFrom`. Per-task fields stay (`task`, `agent`, `role`, `tools`, `model`, `worktree`).

`SwarmConfig.delegate`:

```json
{
  "delegate": {
    "idleTimeoutMin": 5,
    "asyncTimeoutMin": 30,
    "syncTimeoutMin": 5,
    "maxDepth": 2,
    "notifyIfRead": "skip",
    "fleetShortcut": ""
  }
}
```

Parsed defensively in `src/core/config.ts` (`parseDelegateConfig`), validated with warnings, defaults from `DEFAULT_CONFIG`.

### 4.6 Watchdogs

- Per-run hard timeout: `timeoutMinutes` (per call) else `asyncTimeoutMin` (async) / `syncTimeoutMin` (sync).
- Idle watchdog: no activity for `idleTimeoutMin` → mark run `failed` with reason `idle-timeout` (never `aborted`, so resume/retry works).
- EOF grace and settled-but-not-exited grace around process exit.
- Activity fed from `onEvent`/`onStderr` already wired through `Runtime.run`.

### 4.7 Role resolution (hybrid)

- `Runtime.resolveAgent(name, { inlineRole?, allowBuiltin? })`; `allowBuiltin` passed only by `swarm_delegate`.
- Order: project role file (always wins) → inline role/tools layer → built-in fallback (only the 5 names, fixed toolset) → error naming the missing role and project roles available.
- Global user agents remain refused under `customRolesOnly`.
- `src/core/prompt.ts`: state the priority rules and the handoff contract (objective, boundaries, output format) in `<swarm_orchestration>`.

### 4.8 Nesting

- `src/core/child.ts` already sets `PI_SWARM_DEPTH = depth + 1`; add `PI_SWARM_DELEGATE_MAX_DEPTH` (default 2).
- A delegate child below `maxDepth` can use `swarm_delegate`, `swarm_delegate_wait`, and `swarm_delegate_cancel`. Its descendant cannot gain tools the caller lacks. Team and workflow workers do not gain these tools; teammate messaging is unchanged.

### 4.9 `/swarm fleet`

- Lists delegate runs (in-process + `.pi/swarm/delegate/*/status.json`): status, label, cost, artifacts.
- `/swarm fleet cancel <runId>`; `/swarm fleet show <runId>` prints paths.
- `delegate.fleetShortcut` registers a shortcut only when non-empty.

## 5. Invariant changes

- **Invariant 12**: `SWARM_TOOL_NAMES` adds `swarm_delegate_wait`, `swarm_delegate_cancel`; prompt section, `scripts/diagnose-prompt.mjs`, `test/prompt.test.ts` updated together.
- **Invariant 13**: built-in fallback allowed **only** inside `swarm_delegate` for the 5 names; team/workflow keep strict `customRolesOnly`; project roles override by name.
- **Depth rule**: at `depth >= 1`, delegate tools allowed up to `maxDepth`; `swarm_agent`/`swarm_team`/`swarm_workflow` remain lead-only.
- **Invariant 7** holds: all state under `.pi/swarm/`.

## 6. Files to touch

- `src/modes/delegate.ts` — async path, new params, resume, artifact refs.
- `src/core/delegate-runs.ts` (new) — run registry, status/artifacts, wait/cancel, notifications data.
- `src/modes/delegate-tools.ts` (new) or in `delegate.ts` — `swarm_delegate_wait`, `swarm_delegate_cancel`.
- `src/core/args.ts` + `test/args.test.ts` — normalisers for the new params/tools.
- `src/core/config.ts` — `delegate` block parsing.
- `src/runtime.ts` — `allowBuiltin` in `resolveAgent`, session file option, activity events, delegate run wiring.
- `src/core/worker.ts` / `src/core/child.ts` — session file + `PI_SWARM_DELEGATE_MAX_DEPTH`.
- `src/index.ts` — tool registration (incl. depth), notification forwarding, `/swarm fleet`, shortcut.
- `src/core/prompt.ts` + `test/prompt.test.ts` + `scripts/diagnose-prompt.mjs`.
- `src/core/agents.ts` — fixed built-in fallback toolsets.
- Docs: `docs/CUSTOM-AGENTS.md`, `skills/orchestration/SKILL.md`, `README.md`, `AGENTS.md`.

## 7. Test plan

- Unit: `parseDelegateConfig`; args normalisers; run registry state machine; artifact writing + prune; role resolution priority (project > inline > built-in > error) and `allowBuiltin` false outside delegate; depth registration matrix.
- E2E (fake pi, extend `test/fixtures/fake-pi.mjs` with directives for session file + activity events): async default interactive vs sync downgrade; wait (settle, timeout, dedupe); cancel (running, queued); resumeFrom (failed/cancelled, missing session error); notification envelope + recovery notice + read-suppression; `/swarm fleet` listing; nesting depth 1→2 allowed, 2→3 blocked.
- Prompt tests: new tool names, priority rules, handoff contract text.
- Scripted live suites: `node scripts/dogfood.mjs` and `node scripts/redteam.mjs` stay green.

## 8. Verification gate

Current verification (2027-01-01, pi 1.6.0, Android/Termux):

- `CI=1 npm run check`: PASS — typecheck clean; 320 tests passed across 22 files.
- `node scripts/dogfood.mjs` with `SWARM_REPORT_DIR=reports/coexistence-2027-01-01`: PASS — 7 passed, 0 known findings, 0 failed. Evidence: `reports/coexistence-2027-01-01/dogfood.md`.
- `node scripts/redteam.mjs` with the same report directory: PASS — 20 passed, 2 existing known findings (`RT-09`, `RT-10`, the documented absence of a real sandbox), 0 failed. Evidence: `reports/coexistence-2027-01-01/redteam.md`.
- `node scripts/diagnose-prompt.mjs --ext none --with npm:billion-context`: PASS — all six Swarm tools and all three ACP tools were exposed; ACP declarations remained callable; the preference paragraph was present; no takeover or prompt stripping was detected.
- Real-model verification was run after the current code and tests were settled:
  - Command: `BILI_PORT_ZONE=200 ... PI_TEST_PROVIDER=nvidia PI_TEST_MODEL=thinkingmachines/inkling-2-small node scripts/realtest-toolchoice.mjs` (the API key was read from the local Pi auth file and was not printed or stored).
  - Environment: real NVIDIA model `thinkingmachines/inkling-2-small`; isolated installation of `billion-context` v0.1.219; real Pi 1.6.0; competitor proxy placed in a separate port zone because another local ACP proxy was already active.
  - Result: PASS — `stop reason: choice-made`; `tool calls: swarm_delegate`; `RESULT: PASS — the model delegated with swarm_delegate`.
  - This is a live tool-choice verification, not a scripted/fake-model result. It proves the current prompt makes the model choose `swarm_delegate` in the coexistence scenario. It does not claim a statistical success rate for all models or prompts.
- A separate `node scripts/realmodel.mjs --only R-DF-06 --strict` attempt was stopped by the 1000-second command-wrapper limit before producing a verdict. It is intentionally not reported as PASS or FAIL. The successful live tool-choice run above is the current real-model evidence requested for this change.
- Scripted coverage still verifies delegate nesting, headless sync downgrade, context-tool filtering, empty `contextTools`, and explicit `tools: []`/`--no-tools`; the real Pi prompt diagnosis verifies coexistence declarations and preference-only guidance.

## 9. Risks and accepted assumptions

- Async default is a breaking change for model expectations and existing e2e tests → tests updated (headless or `async: false`).
- Built-in fallback can make the model lazy about defining roles → priority rules in the prompt section + prompt tests.
- Nesting adds runaway/cost risk → `maxDepth: 2`, ledger budget, semaphore.
- Real-model runs are provider- and model-dependent; the recorded evidence covers delegate, team, workflow, prompt-injection resistance, and the interactive RPC contract, but does not claim a statistical success rate. The 1154-second Inkling run also shows that slow reasoning needs a generous timeout.

## 10. Open items

None for the requested coexistence and real-model verification. The live result is one model/prompt sample, so it must not be read as a model-wide success rate. No commit, push, or PR was performed in this session.
