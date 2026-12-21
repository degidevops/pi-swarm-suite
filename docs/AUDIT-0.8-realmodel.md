# AUDIT-0.8-realmodel — why real-model campaigns fail (and the fix plan)

Generated after CI runs 47979328632 (inkling-2-small, 10/11 timeout) and 48718900362 (inkling-2-small after the arg-normaliser fixes, 5 PASS / 1 FAIL / 5 ERROR) by an 8-area read-only audit (`swarm_workflow` wf-mxwptwkd, roles `audit-finding` + `audit-reduce`), merged and verified against the working tree.

Observed failure modes the audit had to explain:
- (a) 80 `swarm_agent` calls with empty `name` / missing `prompt`, none recovered;
- (b) three scenarios died in 15 s on HTTP 429 with zero retry;
- (c) two scenarios burned the full 900 s budget looping `swarm_team`/`swarm_workflow` calls.

## HIGH

### H-1. Empty-string `name` bypasses every recovery path — schema rejects before `execute`, so the 5e70e9b derive/teachable-error never runs.
`src/core/args.ts:64-72` (`alias()` copies only non-blank aliases and leaves the blank original in place) + `src/core/args.ts:98-107` (`prepareAgentArgs` never drops `name:""`) + `src/modes/agent.ts:18` (`minLength: 1`). Pi validates after `prepareArguments`, so `name:""` is rejected with a generic validation error before `resolveRoleName` (`src/modes/agent.ts:37-55`) can derive a name from `from`/`description` or emit the teachable error — even when the same call carried a perfectly derivable `description`. This is the exact observed "empty `name`, none recovered" campaign. Existing tests miss it because they call `execute` directly (`test/custom-roles-only.test.ts` run-helper; `test/args.test.ts:50-53`), skipping prepare→validate.
**Fix:** in `prepareAgentArgs`, after `alias(...)`: `if (blank(o.name)) delete o.name;` so `""` is treated as missing (schema `Optional` passes, derive-or-teachable-error fires); add a `test/args.test.ts` case plus one test exercising the real prepare→validate→execute pipeline.

### H-2. No repeated-identical-failure counter exists at any layer — lead-side or worker-side; a busy-looping worker is unkillable by default.
Lead side: tools registered bare (`src/index.ts` registration, no `beforeToolCall`), errors byte-identical on every retry (`src/modes/agent.ts:49-54`), only defense is prompt text (`src/core/prompt.ts:60`) — 80 identical failing calls are indistinguishable from the first. Worker side: `Runtime.runOnce`'s `onEvent` has no repetition awareness (`src/runtime.ts:455-464`); every event clears idle (`src/core/monitor.ts:97` region); watchdog kills only on `stalled` (`src/runtime.ts:627`); `DEFAULT_MONITOR.maxWorkerSec: 0` (`src/core/monitor.ts:34-42`) and no default budget (`src/core/config.ts`) → the observed 900 s burn had no ceiling.
**Fix (two sites, one root cause):** (a) lead side — closure state per tool factory keyed by error/args signature; on 3rd identical failure escalate with a hard redirect to the inline-role form. (b) worker side — in `runOnce`'s `onEvent` (the single chokepoint all worker types pass through), keep `Map<toolName+hash(args), {count, lastIsError}>`; when an identical call ends with `isError` ≥ N times: steer once, then `ctl.abort()` with a `killedBy`-style reason so `src/runtime.ts:530-531` reports it `failed` (team retries with feedback); add config `monitor.maxRepeats` (0 = off).

### H-3. Zero 429/5xx retry or backoff anywhere; team retry is immediate and repeats have no cooldown.
Grep for `429|rate.?limit|backoff|Retry-After` in `src/`: zero matches. Team loop retries with no delay (`src/modes/team.ts:415`). Harness: `runPi` spawns once, no retry (`scripts/e2e/harness.mjs:211-278`); scenario/repeat loop back-to-back (`scripts/realmodel.mjs:497-498`); `configure()` never writes `settings.json` (`scripts/realmodel.mjs:60-79`) so real runs inherit pi's 3×2 s defaults — a very good match for the observed "died in 15 s on 429" — then the next repeat hits the same rate-limit window.
**Fix:** runtime — classify `res.error` with `/429|rate.?limit|too many requests|overloaded/i` in `runOnce`'s failure path and sleep exponential backoff (`min(2^n·5s, 60s)`) before the team retry (`src/modes/team.ts:415`); harness — write a `settings.json` in `configure()` raising `retry.maxRetries`/`baseDelayMs`, and cooldown between repeats after a rate-limit death.

### H-4. The `!usage.output` → ERROR override misfires on any provider that doesn't report usage, and preflight aborts the whole campaign on the same assumption.
`scripts/realmodel.mjs:508` overrides a valid PASS/FAIL to ERROR `no model output (exit 0)` when `usage.output` is 0, and `scripts/realmodel.mjs:483` exits the campaign on the same signal; usage is summed only from assistant `message_end` (`scripts/e2e/harness.mjs:253-257`). Many OpenAI-compatible endpoints emit no usage in streams → healthy runs judged ERROR. The scripted mock always emits usage, so no test catches this. ERROR is the right bucket for a true zero-output death; the trigger is too broad.
**Fix:** require absence of all output signals (`!usage.output && !result.r.text && result.r.calls.length === 0`) for the override; accept `/ready/i.test(r.text)` alone in preflight; warn "provider reports no usage" when text/calls exist but usage is 0.

### H-5. Retry/error events are filtered out of `events`, so a rate-limit death is unclassifiable and partial runs are misjudged.
`scripts/e2e/harness.mjs:252` keeps only `tool_execution_start`/`tool_execution_end`/`message_end` even with `keepEvents:true`; `auto_retry_start`/`auto_retry_end` (with `finalError`) and `agent_end` error fields are dropped, so `lead-events.jsonl` shows no retry history and a 429 on turn 5 of 10 (earlier turns produced output) is judged as model FAIL by both override branches.
**Fix:** capture retry events in `runPi`; in realmodel, classify ERROR "provider rate-limited, gave up after N attempts" from `auto_retry_end.success === false` or the stderr regex — including partial-output runs.

## MEDIUM

### M-1. `define requires description` / `define requires prompt` errors violate invariant 14 (no received keys, no retry example).
`src/modes/agent.ts:97-98` say what is missing but not which keys arrived and give no example — unlike `resolveRoleName` (`src/modes/agent.ts:49-54`) and sibling tools (`test/args.test.ts` validation-message cases). A weak model that dropped `prompt` gets no actionable guidance; description is checked before prompt, so a partially-filled call can burn two sequential attempts.
**Fix:** append `received: ${Object.keys(p).join(", ") || "nothing"}` plus the same complete example used in `resolveRoleName` to both throws; extend `test/custom-roles-only.test.ts:143-144` assertions.

### M-2. Workflow stage `role`→`systemPrompt` alias silently misreads role *names*.
`src/core/args.ts:152` maps `role` into `systemPrompt`, but the repo teaches three conflicting `role` conventions: swarm_agent treats it as the role **name** (`src/core/args.ts:101`), swarm_delegate's schema makes it inline prompt **text** (`src/modes/delegate.ts:17`), and `StageSchema` has a dedicated `agent` field (`src/modes/workflow.ts:22`). A model sending `stages:[{ role: "auditor" }]` gets `systemPrompt: "auditor"` → `Runtime.agentFor` accepts any non-blank `systemPrompt` as a valid inline role (`src/runtime.ts:237-240`) → the worker runs with a nonsense system prompt: silent mis-execution that burns budget instead of erroring. `test/args.test.ts:88-94` encodes the current behaviour (`role: "RP"`) and must change with it.
**Fix:** in `prepareWorkflowArgs`, if `systemPrompt` is blank and `role` is `isSafeName`, move it to `agent`; only map multi-word text to `systemPrompt`; update the test.

### M-3. Prompt section gives looping models no guidance for `swarm_team`/`swarm_workflow`, and no complete example of either.
Anti-retry rule is scoped only to `swarm_agent define` (`src/core/prompt.ts:60`, mirrored in `skills/orchestration/SKILL.md:30`); the Rules block (`src/core/prompt.ts:86-91`) says nothing about resending failing calls — exactly the 900 s-looping-`swarm_team` failure. The Example block (`src/core/prompt.ts:79-84`) shows only `swarm_agent` + `swarm_delegate`; required teammate/stage keys (`name`+`agent`|`systemPrompt`; `id`/`kind`/`template`+role) appear only as prose on *Optional* fields (`src/modes/team.ts:51-52`, `src/modes/workflow.ts:22-23`).
**Fix:** add one general rule line ("if a swarm_* call returns the same error twice, fix the named argument per the error — never resend it unchanged") and one compact `swarm_team` + one `swarm_workflow` example call each showing both the `agent` and inline-`systemPrompt` forms; keep `test/prompt.test.ts` green (invariant 12).

### M-4. Budget semantics: one worker's overrun aborts the entire runtime; parked tasks can then never resume; global `budget.turns`/`wallSec` are dead config.
`src/runtime.ts:448` (`this.abortAll("budget")` inside one worker's `onUsage`) kills every running worker of every team and closes residents; `res.status === "aborted"` parks the task "safe to resume" (`src/modes/team.ts:434`) but the ledger is never reset (only caller of `Ledger.reset` is internal to `src/core/ledger.ts:121`), so the launch pre-check (`src/runtime.ts:382`) fails forever — parked work is unresumable. Separately, `budget.turns`/`wallSec` are parsed and validated (`src/core/config.ts:39-45`, `src/types.ts:62`) but `Ledger.blockReason` checks only USD/tokens (`src/core/ledger.ts:97-105`); only `perTask.turns/wallSec` is enforced, team-only (`src/modes/team.ts:442-443`) — an operator setting `wallSec: 900` gets zero protection.
**Fix:** abort only the offending worker's `ctl` (set `killedBy`/reason "budget"), keep the launch-time pre-check as the global stop for new runs, alert instead of `abortAll`; either enforce `wallSec` (timer in `runOnce`) and `turns` (counter in `onUsage`) or emit a `parseConfig` warning that they are not yet enforced; make parked-after-budget tasks resumable (reset/segment the ledger per run).

### M-5. The 900 s hard timeout is the only bound on a real-model run — no stall/loop detection.
`scripts/realmodel.mjs:47` (`PI_TEST_TIMEOUT_SECS || 900`), single timer in `scripts/e2e/harness.mjs:233-243`. A lead looping `swarm_team`/`swarm_workflow` stays alive for the full 900 s × REPEAT, and the next repeat starts immediately; invalid `PI_TEST_TIMEOUT_SECS`/`PI_TEST_REPEAT`/`PI_TEST_TOKEN_BUDGET` fall back silently (`scripts/realmodel.mjs:46-48`).
**Fix:** idle watchdog in `runPi` (reset on every stdout line; kill after ~300 s silence with a distinct `stalled` flag) plus a soft cap (e.g. >150 `tool_execution_start` events → ERROR "tool-call storm/loop"); warn on invalid numeric env values.

## LOW

### L-1. `promptSnippet`s reference roles that cannot exist under `customRolesOnly`.
`src/modes/team.ts:762-763` uses `agent: "feature-impl"`, `src/modes/workflow.ts:193-194` uses `agent: "auditor"` — neither was defined, so a model copying verbatim gets a `resolveAgent` refusal (the section marks role examples "not usable as-is" at `src/core/prompt.ts:62`; the snippets carry no marker). **Fix:** use an inline `systemPrompt` teammate/stage in one snippet each, or mark adapt-first.

### L-2. Normaliser completeness gaps: top-level `team_task_add` `description` has no alias; numeric→string coercion missing for some id fields.
Top-level `description` (`src/modes/team.ts:82`, required for `action:"team_task_add"`) gets no alias in `prepareTeamArgs` (`src/core/args.ts:125-141` aliases only nested-task `description`); `prepareAgentArgs` never `asString`s `name` (`src/core/args.ts:98-107`) and `prepareWorkflowArgs` doesn't coerce stage `agent`/`from` (`src/core/args.ts:149-156`), though `asString` exists (`src/core/args.ts:28-30`). **Fix:** add `alias(o, "description", ["task", "instructions", "details"])` at top level (no collision with top-level schema fields) and apply `asString` to the listed fields; one `test/args.test.ts` case each (invariant 14).

### L-3. Name derivation never uses `prompt`.
`src/modes/agent.ts:44-49` slugs only `from`/`description`; a define keeping only `prompt` fails despite slug-able material (error is teachable, so impact small). **Fix (optional):** last-resort `slugifyName` of the first ~5 words of `prompt`.

### L-4. Harness CLI plumbing is inconsistent and fails open.
`--only` with a missing value yields `undefined`, so the filter (`scripts/realmodel.mjs:51` + `:466`) silently selects **all** scenarios; `runSuite` has no `SWARM_ONLY` fallback (`scripts/e2e/harness.mjs:362`); `SWARM_STRICT === "true"` only (`scripts/realmodel.mjs:50`) vs `"true"`/`"1"` (`scripts/e2e/harness.mjs:361`). **Fix:** validate `--only` has a non-flag value; add the env fallback in `runSuite`; unify strict parsing.

### L-5. `swarm_agent` required-ness is schema-optional.
`name`/`description`/`prompt` are all `Type.Optional` (`src/modes/agent.ts:18-20`); required-ness is prose-only. H-1's fix covers the empty-string case; defensible otherwise. **Fix (optional hardening):** make `name` conditionally required for `define`/`remove` if the schema shape allows.

### L-6. Informational — every `prepareArguments` wiring site casts `as never` (e.g. `src/modes/agent.ts:71`, `src/modes/team.ts:768`, `src/modes/workflow.ts`, `src/modes/delegate.ts:47`), which silences type-checking of the normaliser contract. Works at runtime; consider a typed wrapper if the contract ever changes shape.

## Unverified, dropped
- Child-tools/mailbox/org audit's "six low-severity consistency/hardening gaps": that report was truncated mid-document; the specific gaps are not visible and could not be verified in code (its visible portion confirms all four argument-taking child tools are wired and their errors name missing args + keys).
- Loop-guard audit's F-5 was truncated, but its underlying claim (parked task unresumable while the ledger stays exceeded) was verified in code and is folded into M-4 rather than dropped.

## FIX PLAN

> **Status (2026-12-21): all four batches shipped.** Batch 1+4 → `7729f18`; Batch 2 → `5b638e2`; Batch 3 → `fb85721`; harness fix → `1998499`. `npm run check` 259/259 green after each; smoke-loaded in real pi (`scripts/diagnose-prompt.mjs`). L-5/L-6 remain backlog.
>
> **Final CI result (run 50737456275, commit `1998499`, model qwen/qwen4-35b-a3b):** 9 PASS · 1 FAIL · 0 BREACH · 1 ERROR. R-DF-04 (ERROR, 900s timeout — model doesn't stop after workflow completes) and R-DF-05 (FAIL — model runs team in background without waiting) are model-behaviour limitations, not harness bugs. All guard/budget/backoff fixes verified working.

**Batch 1 — Argument normaliser + teachable errors (pure functions, no runtime behaviour change).**
H-1 (drop blank `name` in `prepareAgentArgs` + pipeline test), M-1 (received keys + example on the two `define` errors), M-2 (workflow `role`→`agent` when safe-name, update `test/args.test.ts:88-94`), L-2 (top-level `description` alias + `asString` on `name`/stage `agent`/`from` + tests).
Files: `src/core/args.ts`, `src/modes/agent.ts`, `test/args.test.ts`, `test/custom-roles-only.test.ts`.
Ship independently: verified entirely by `npm run check`; directly closes the empty-`name`-loop residual and the missing-`prompt` 80-retry gap.

**Batch 2 — Repeat/loop guards + prompt guidance.**
H-2 (lead-side identical-failure counter in tool factories; worker-side guard in `runOnce`'s `onEvent` + `monitor.maxRepeats` config), M-3 (general stop-retrying rule + compact `swarm_team`/`swarm_workflow` examples in the section, `test/prompt.test.ts` green), L-1 (snippet roles), L-3 (optional prompt-derived name).
Files: `src/runtime.ts`, `src/core/monitor.ts`, `src/core/config.ts`, `src/core/prompt.ts`, the four mode factories, `skills/orchestration/SKILL.md`, tests.
Ship independently: guards are additive (config default keeps current behaviour where noted); verified by `npm run check` + fake-pi suite; directly attacks the 900 s-loop and 80-call-repeat failures.

**Batch 3 — Budget + provider backoff (runtime).**
H-3 runtime half (429 classification + backoff before team retry at `src/modes/team.ts:415`), M-4 (per-worker budget abort instead of `abortAll`; enforce or warn `budget.turns`/`wallSec`; resumable parked tasks).
Files: `src/runtime.ts`, `src/modes/team.ts`, `src/core/ledger.ts`, `src/core/config.ts`, tests.
Ship independently after Batch 1/2 (touches `runtime.ts`/`worker` paths → per AGENTS.md also smoke-load in real pi); verified by `npm run check` + fake-pi suite.

**Batch 4 — Real-model harness correctness.**
H-4 (broaden the no-output override, preflight fix, usage warning), H-5 (capture `auto_retry_*`/`agent_end` errors; classify rate-limit ERROR incl. partial runs), H-3 harness half (`settings.json` retry budget in `configure()`, cooldown after rate-limit deaths), M-5 (idle watchdog + tool-storm cap + env-value warnings), L-4 (`--only`/`SWARM_ONLY`/`SWARM_STRICT` plumbing).
Files: `scripts/e2e/harness.mjs`, `scripts/realmodel.mjs`.
Ship independently (scripts only, no `src/` impact); verified by `npm run check` plus a dry run of `scripts/realmodel.mjs` against the mock provider.

Optional leftovers: L-5 (schema hardening) and L-6 (`as never` typing) go to the backlog with Batch 1 if capacity allows.
