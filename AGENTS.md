# AGENTS.md — pi-swarm-suite

A single pi extension that provides three orchestration modes behind one runtime, so nothing conflicts:
`swarm_agent` (role builder), `swarm_delegate` (subagents), `swarm_team` (lead + teammates, shared task list, mailbox), `swarm_workflow` (fan-out/reduce with journaled resume). Plus `/swarm` command (incl. `doctor`), one live widget, one skill, five built-in agents, and a `<swarm_orchestration>` system-prompt section.

## Commands
- `npm install` — install deps (peer: `@earendil-works/pi-coding-agent`, `typebox`)
- `npm run typecheck` — `tsc --noEmit` (must be clean)
- `npm test` — vitest (unit, real-git, and end-to-end tests against `test/fixtures/fake-pi.mjs`)
- `npm run check` — both
- Try it: `pi -e ./src/index.ts` (needs a configured model), or `pi install ./` for a local install
- Diagnose without a token: `node scripts/diagnose-prompt.mjs` (headless prompt capture; `--ext none` after `pi install ./`)
- Real-model tool-choice test: `PI_TEST_PROVIDER=… PI_TEST_MODEL=… PI_TEST_API_KEY=… node scripts/realtest-toolchoice.mjs`

## Architecture (read docs/ARCHITECTURE.md first)
- `src/runtime.ts` — ONE `Runtime`: launches every worker (concurrency, budget, ledger, abort, widget). All modes go through `Runtime.run()`. Never spawn processes anywhere else. Also handles cross-process steer polling (`ensureSteerPolling`), per-agent costs (`agentCosts`), attach state (`listAttachableTeams`, `getTeamRunning`, `getTeamWorkers`, `getTeamJobs`).
- `src/core/` — building blocks: `child.ts` (arg/env/binary for children), `worker.ts` (one-shot JSON worker + `Collector`), `rpc.ts` (steerable RPC worker), `tasks.ts`, `mailbox.ts`, `journal.ts`, `git.ts`, `gates.ts`, `scope.ts`, `review.ts`, `eventlog.ts`, `config.ts`, `agents.ts` (example roles, discovery of user/project agent files, `serializeAgent`, `projectAgentsDirForWrite`), `prompt.ts` (system-prompt section + competitor detection), `doctor.ts` (`/swarm doctor` report), `ledger.ts`, `pool.ts`, `util.ts`, `attach.ts`, `transcript.ts`.
- `src/child-tools.ts` — teammate-side tools (`team_message`, `team_inbox`, `team_tasks`, `team_task_request`); `src/ui.ts` — tool renderers; `src/ui-dashboard.ts` — `DashboardComponent` for `/swarm board`.
- `src/modes/` — `agent.ts` (swarm_agent), `delegate.ts`, `team.ts`, `workflow.ts`; each exports a tool factory taking `getRt(cwd)`.
- `src/index.ts` — registers tools + `/swarm`, injects `<swarm_orchestration>` with live competitor detection, and exposes `/swarm doctor`. Children get teammate tooling when configured; only delegate workers below the depth limit get delegate tooling.

## Invariants — do not break
1. Tool names are `swarm_*` and the command is `swarm`. Do not register generic names like `workflow` or `Agent` (that caused collisions with other packages).
2. Exactly one skill (`skills/orchestration`). Do not add a second skill with an overlapping name.
3. Agents never merge into the user's branch. Merging is only `/swarm merge <team>` (human-triggered, requires clean tree, aborts on conflict).
4. Project-level config (`.pi/swarm.json`) and project agents (`.pi/agents`) load ONLY when `ctx.isProjectTrusted()`. `gates` are shell commands: treat config as code.
5. All names that become file paths go through `assertSafeName` (no traversal).
6. Child processes run with `shell: false` (gates are the only `shell: true`, from trusted config).
7. State lives under `<cwd>/.pi/swarm/` and is excluded via `.git/info/exclude`; never write elsewhere in the repo.
8. No `any` leaking from untrusted JSON: parse defensively (`readMessage`, `parseConfig`).
9. Headless workers must never block on UI: `RpcWorker` auto-cancels extension dialogs. Keep that.
10. Anything that steers/aborts a worker goes through `Runtime` (`steer`, `abortAll`, `stopJob`), never directly to a process.
11. Child tool names in `CHILD_TOOL_NAMES` (runtime.ts) must match `child-tools.ts`, or `--tools` allowlists will hide them.
12. Model visibility is part of the product: the `<swarm_orchestration>` section, example-style `promptSnippet`s (never `name: description` — pi already prefixes the name) and the example roles exist so the model prefers these tools over competing delegate packages. The section has two variants (`buildSwarmSection(competitors, customRolesOnly)`): in the default mode it tells the model to build its own roles with `swarm_agent`. `SWARM_TOOL_NAMES` now has six tools (incl. `swarm_agent`, `swarm_delegate_wait`, `swarm_delegate_cancel`); if you change tool names, update `SWARM_TOOL_NAMES`, the section builder and `scripts/diagnose-prompt.mjs` together, and keep `test/prompt.test.ts` green.
13. Built-in agents (reviewer/researcher/planner/oracle/worker) are EXAMPLES. With `customRolesOnly` (default true) `Runtime.resolveAgent` refuses global user agents and a missing agent; `swarm_team`/`swarm_workflow` also refuse built-ins, while `swarm_delegate` passes `allowBuiltin:true` and falls back to the five built-ins (fixed toolsets). The lead builds project roles with `swarm_agent` (writes `<project>/.pi/agents/*.md`, trusted projects only) or an inline role: `role`/`tools` on a `swarm_delegate` task, `systemPrompt`/`tools` on a `swarm_team` teammate or `swarm_workflow` stage (all go through `Runtime.agentFor`). `customRolesOnly:false` restores the old cold-start behaviour (user/project files override built-ins by name). Agent files are re-read on every resolve (`Runtime.reloadAgents`).
15. Delegate-only nesting: `Runtime.run` passes the extension + `DELEGATE_TOOL_NAMES` to delegate children while `depth + 1 < delegate.maxDepth` (default 2), and `src/index.ts` at `depth >= 1` registers only `swarm_delegate`/`swarm_delegate_wait`/`swarm_delegate_cancel` (never `swarm_agent`/`swarm_team`/`swarm_workflow`, which stay lead-only). `PI_SWARM_DEPTH` + `PI_SWARM_DELEGATE_MAX_DEPTH` carry the depth. Background delegate runs live under `.pi/swarm/delegate/<runId>/` (`out.md`, `activity.jsonl`, `status.json`, `session*.jsonl`); `/swarm fleet` lists them.

14. Model-produced arguments are normalised in `src/core/args.ts`, wired as `prepareArguments` (pi runs it BEFORE schema validation) on every tool the model can call: `swarm_*` and the teammate tools. It recovers renamed/dropped fields (`role`→`name`), JSON-string arrays, numeric ids and `"true"` booleans, and must never throw. Any new tool or parameter gets a normaliser entry and a case in `test/args.test.ts`. Names are checked with `isSafeName`/`assertSafeName`, which reject non-strings (RegExp.test(undefined) is true). Tool errors must say which argument is missing and which keys arrived.

## Conventions
- TypeScript, ESM, `.ts` import suffixes, strict mode. Tabs/spaces: follow existing files (2 spaces).
- Errors in tool `execute`: `throw new Error(clear message)` for invalid input; return text for run outcomes.
- Add a vitest test for every new pure function. Git behaviour is tested against real temp repos.
- `promptSnippet`s must be single-line concrete call examples (see invariant 12); every char costs tokens on every request.

## Roles (custom-roles-only, default)
- Flow: lead calls `swarm_agent define` → `<project>/.pi/agents/<name>.md` (`src/modes/agent.ts`) → `Runtime.resolveAgent(name)` re-reads files (`reloadAgents`) and accepts only `source: "project"` (inline roles on `swarm_delegate` are built by `Runtime.inlineAgent`, source `"inline"`).
- Enforcement lives ONLY in `Runtime.resolveAgent`; every mode (delegate/team/workflow, team reviewer) must resolve agents through it. Never read `rt.agents` directly to pick an agent to run.
- `swarm_agent` writes only inside the project agents dir, only for trusted projects, validates names with `assertSafeName` and tool names with a regex, and never overwrites without `overwrite:true`. Never make it write to `~/.pi/agent/agents` (roles are per project, not global).
- User-facing reference: `docs/CUSTOM-AGENTS.md`. Keep it, the skill (`skills/orchestration/SKILL.md`), the prompt section and README in sync when role behaviour changes.

## Testing notes
- `test/helpers.ts` `mkRuntime` sets `customRolesOnly:false` so older e2e tests can use plain agents; enforcement is tested in `test/custom-roles-only.test.ts` and `test/custom-agents.test.ts`. A bare `new Runtime(..., DEFAULT_CONFIG ...)` is strict.
- `PI_SWARM_PI_BIN=test/fixtures/fake-pi.mjs` swaps in the scripted pi. Directives (`FAIL:`, `COST:`, `SLEEP:`, `WRITE:`, `WRITE_BAD:`, `MSG:`, `DIALOG:`) are documented at the top of that file. Extend the fake when you add protocol features, and keep it faithful to pi's documented JSON/RPC events.

## Live tests (real pi)
`scripts/dogfood.mjs` (the swarm working on a copy of this repo) and `scripts/redteam.mjs` (hostile model vs guard rails) use `scripts/e2e/harness.mjs`; `scripts/realmodel.mjs` needs an API key. See docs/LIVE-TESTING.md. Run both scripted suites when you touch `src/`. When you fix a finding, delete its entry from `scripts/e2e/known-findings.json` in the same change; never add an entry just to turn CI green without recording cause and proposal.

## Verify before finishing a change
`npm run check` passes. If you touched `worker.ts`, `runtime.ts`, `attach.ts` or the tools, also smoke-load in real pi (see docs/ARCHITECTURE.md "Smoke test") and say what you could not test.

## tmux = real agents (v0.5.0)
With `tmux.enabled`, `Runtime.run()` starts every worker through `src/core/tmux-worker.ts` (`TmuxWorker`): a REAL interactive pi (no `--mode`) in a tmux window opened by `TmuxManager.openAgent` (layouts `windows`|`tiled`). Control is a file channel (`src/core/tmux-control.ts`): worker→lead `events.jsonl`, lead→worker `commands.jsonl` (steer/abort/quit), heartbeat `alive`, exit code `exit`, secrets in `env.sh` (0600, deleted once the worker reports `ready`). The worker side is `src/core/tmux-child.ts` (`installTmuxChild`, loaded when `PI_SWARM_CTL_DIR` is set at depth>=1). `TmuxWorker` mirrors `RpcWorker`'s surface (`result`, `steer`, `abort`, `probe`) — keep them in sync. Fallback when tmux is off/unusable: `RpcWorker`/one-shot + the old log-follower viewer (`openWorker`). Tests: `test/tmux-real.test.ts` (real tmux + real pi + scripted OpenAI-compatible model; skipped without tmux).

## Resident teammates (v0.6.0)
`RunOptions.resident = "<team>/<mate>"` makes `Runtime.run()` run the task as one more TURN of a long-lived worker: `Runtime.obtainResident` starts it once (`TmuxWorker` when tmux is on, else `RpcWorker`, both with `persistent: true`) and later calls reuse it. Both implement `ResidentWorker` (`worker.ts`): `turn(task, hooks)` with per-turn collector/callbacks/signal, `dead`, `close()`. Turns of one key are serialised by `Runtime.run`'s chain. In persistent mode `agent_settled` ends the TURN, not the process; a process that exits mid-turn resolves the turn as failed and the next call recreates it. tmux residents receive tasks as `steer` commands (an idle pi starts a new turn). `modes/team.ts`: each mate has a HOME worktree (`createHomeWorktree`, detached); each task does `startTaskBranch(home, swarm/<team>/<id>, <root HEAD>)` and `releaseTaskBranch` after, so branch/diff/scope/gate/review semantics are unchanged while cwd stays stable. Planning pass and reviewer stay one-shot (different tool allowlists). The watcher wakes idle residents for question/blocker/review_request mail (`wake()`); `src/core/presence.ts` publishes who is alive so other teammates' `team_ask` knows whether to wait. `closeResidents()` runs in `runTeam`'s finally and from `abortAll`. Tests: `test/resident.test.ts` (fake pi) and the resident case in `test/tmux-real.test.ts` (real tmux + pi).

## Team communication (v0.5.0)
`src/core/org.ts` (org chart, `validateOrg`, `resolveRecipient` for `@manager|@lead|@owner:<path>`, `TEAM_PROTOCOL`), `src/core/mailbox.ts` (atomic `drain(name, take?)`, kinds, `replyTo`, team chat record), `src/child-tools.ts` (`team_message`, `team_ask`, `team_inbox`, `team_directory`, `team_decide`, `team_decisions`, `team_tasks`, `team_task_request` + push watcher active only while the worker is busy). `CHILD_TOOL_NAMES` in `runtime.ts` must list every one of them (invariant 11). The lead is notified of unread mail by the team watcher via `Runtime.alert("message", …)`. `team_ask` consumes only its own answer (`replyTo`); the push watcher skips answers someone is waiting for.

## Supervision / lead-freedom (DESIGNED — not yet implemented; see `SPEC.md` + `PLAN.md`)
A foreground `swarm_team run` blocks the lead inside a tool call: while any task is `in_progress` the settle loop waits and the lead cannot process `rt.alert`s, so a teammate that needs the lead (question/blocker) or a runaway worker traps it until a wall cuts it (the rdf02c realmodel failure). Approved design (Q1–Q6): the lead runs team work **non-blocking** (background, interactive sessions) and stays free; it is **woken event-driven** via `pi.sendMessage(..., { triggerTurn: true })` — pi starts a run for an idle session, already used by `notifyJob` (job settled) and `notifyAlert` (urgent teammate mail). On wake the lead **inspects the worker directly** (tiered per `SPEC.md` Q2: action-summary + `git diff` by default, full transcript only when suspicious) at **checkpoints** (task_completed / plan_ready / gate) and **anomalies** (stuck / error / scope-violation / idle), then climbs a **fixed intervention ladder** (1 steer → 2 message/reassign task→pending → 3 safe-resumable abort, last resort; the lead decides each step). No new always-on LLM supervisor agent — the existing deterministic monitor/watchdog is the cheap trigger/filter (Q1). One-shot (`pi -p`) stays foreground/batch (Q6). Mechanism verified by spike (pi `types.d.ts:755`; `src/index.ts` notifyJob/notifyAlert; `team.ts:909`→`runtime.ts:821`→`index.ts:133`). **Do NOT push without an explicit user request.** Build order + open questions in `PLAN.md`.

## Monitoring / tmux (v0.4.0)
`src/core/monitor.ts` (pure state machine + assess), `src/core/worklog.ts` (per-worker live log), `src/core/tmux.ts` (viewer windows). Wired in `Runtime.run()` via `WorkerOptions.onEvent/onStderr`; `RpcWorker.probe()` sends `get_state`. A watchdog kill is reported as `failed` (never `aborted`) so team retries work. Commands: `/swarm monitor|open|say|kill|tmux`. Tests: `test/monitor.test.ts` (fake pi has `CHATTER:<ms>` and answers `get_state`).

## Integrity guards (v0.7.0)
`docs/AUDIT-0.6.md` documents the v0.6.0 audit (F-1…F-9, N-1…N-5) and how v0.7.0 fixes them:
merge queue in `src/core/merge-queue.ts` (`mergeTeam` never uses `--theirs`; per-branch gates
with rollback; user branch updated only at the end), fail-closed review (`reviewPolicy`,
forced read-only reviewer, review-dirty check via `diffSnapshots`), scoped tasks require
worktrees, persistent ledger (`.pi/swarm/ledger.jsonl`, token budget, `perTask`), global
worker semaphore in `Runtime.run` (`acquireSlot`/`releaseSlot`, queue not drop, team run
lock via PID), wake caps (`wake.maxPerMate`/`cooldownSec`, `wake_suppressed`/`wake_dirty`
events), `safeDeleteBranch` (never deletes unmerged branches — renames to `*.orphan-<ts>`),
N-1 abort-timer fix in `RpcWorker`/`TmuxWorker`.

## Not done yet
See docs/ROADMAP.md. v0.8.0 shipped the PROPOSAL-v0.8 items (default reviewer, strict verdict
parsing, rename/self-commit/user-checkout detection, symlink + task-id guards, worker env
allowlist, headless-tmux fix, merge ignoring swarm-owned dirt — see "Done in v0.8.0" in
ROADMAP.md). Remaining items: resident hygiene (N-2), uniform guarantees across
modes (F-6), worktree bootstrap (F-7/N-5), real sandbox (I; RT-09/RT-10 detection-only until
then), provider backoff, budget reservation, merge bisect, Windows support (#10, untested),
publish (#11, semver policy, pin minimum pi version). Real-model shakedown (#1) is complete
for v0.6.0 —
verified against `nvidia/nemotron-3.5-super-vl-120b-a12b`; rerun before publishing.