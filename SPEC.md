# SPEC — Supervision architecture (lead-freedom & direct inspection)

**Status:** DESIGN APPROVED (not yet implemented). Build order lives in `PLAN.md`.
Decided via one-at-a-time Q&A (Q1–Q6), every choice confirmed by the user.

---

## 1. Problem

`swarm_team run` in the **foreground** blocks the lead inside a tool call. While any task is
`in_progress`, the run's settle loop waits, and the lead cannot process anything — including
`rt.alert` notifications. A teammate that needs the lead (question/blocker), or a slow/runaway
worker, therefore traps the lead until a wall/timeout cuts it off.

Observed concretely in the **rdf02c** realmodel run: an impl-role mate claimed a test-scoped task
(`claimNext` had no scope filter), got confused by the role/task mismatch, asked the **blocked**
lead twice, and the run never settled → 1500s wall. (The mis-assignment itself is fixed separately
by scope-aware claiming, commit `a9b0063`.)

User's framing: this is a **fundamental** problem — the lead should be free and supervise the
workers by **inspecting them directly**, not trapped waiting for a process to finish.

## 2. Goal

- The lead is **never trapped**: it runs team work non-blocking and stays usable.
- The lead supervises by inspecting workers **DIRECTLY** (their actual actions/output/diffs), not
  just by reading status reports.
- Re-engagement is **event-driven**: the lead is woken only when something needs attention
  (settle / checkpoint / anomaly) or when the user speaks.

## 3. Design decisions (Q1–Q6, all confirmed)

| # | Question | Decision | Rationale |
|---|----------|----------|-----------|
| Q1 | Who inspects? | **C** — the lead, with the existing deterministic watchdog as a cheap trigger/filter. **No** new always-on LLM supervisor agent. | Keeps the lead the direct inspector (the user's vision); cheap deterministic filtering; reuses what exists. Evidence: *"Stop Wasting Your Tokens"* (arXiv 2510.26585) — monitoring every interaction is prohibitive; an LLM-free filter should trigger supervision only at critical junctures. |
| Q2 | Inspection depth? | **C** — tiered. Default = action-summary + `git diff`; escalate to the full transcript only when the summary/diff/gate look suspicious. | *"Who Watches the Watcher?"* (ICLR 2027): cheap online monitor + deep audit, "cascade only where it pays". |
| Q3 | Trigger? | **C** — hybrid. **Checkpoints** (task_completed / plan_ready / gate) + **anomaly** escalation (stuck / error / scope-violation / idle). | Escalation only at critical junctures; watchdogs detect anomalies then escalate. |
| Q4 | Intervention? | **B** — a fixed tiered ladder the lead climbs: **(1) steer → (2) message/reassign** (task→pending) → **(3) safe-resumable abort** (last resort, task→pending). The lead decides each step. | Tiered, human-like escalation; abort only as a last resort and always resumable. |
| Q5 | Blocking? | The lead **never blocks**. Event-driven: start a non-blocking job → turn ends → lead free → rebuilt by an alert on settle/anomaly/checkpoint, or by a user message. | User: *"saya tidak ingin lead terblock"*. |
| Q6 | One-shot? | **A** — one-shot (`pi -p`) = batch execution; the process runs the team to completion. Supervision applies to **interactive** sessions. | In one-shot there is no interactive lead to supervise; background jobs are lost when the turn ends. |

## 4. Verified mechanism (step-0 spike)

pi **can** wake an idle session: `pi.sendMessage(msg, { triggerTurn: true })` "starts a run …
**while idle**" (pi `types.d.ts:755`). pi-swarm-suite already uses this:

- `notifyJob` (`src/index.ts:129`): a background job settles → `triggerTurn:true` → wakes the lead.
- `notifyAlert` (`src/index.ts:143`): **urgent** teammate mail (question/blocker/review_request) →
  `triggerTurn:true` → wakes the lead. ("stalled" is currently `triggerTurn:false`.)

Full background-team-job chain: `team.ts:909 rt.startJob(...)` → job runs async, the lead's turn
ends (**lead FREE**) → on settle `runtime.ts:821 this.onJobDone(job)` (wired to `notifyJob` at
`index.ts:175`) → `notifyJob` (`index.ts:129`) sends the job result with `triggerTurn:true` (`:133`)
→ the idle lead is woken.

**Implication:** the rdf02c deadlock is already solvable with existing pieces **if** the lead runs
in the background. The remaining gap is intermediate checkpoint/anomaly wakes + an inspection
packet + the intervention ladder.

## 5. Architecture / components

1. **Background-by-default (interactive).** `swarm_team run` in an interactive session defaults to
   `background:true` (prompt/snippet guidance) so the lead stays free. One-shot keeps foreground.
   *Dependency:* this only works if interactive vs one-shot can be told apart — unresolved (see
   `PLAN.md` open questions); until then it is best-effort guidance, **not** a hard default flip
   (flipping the `background` default would break one-shot runs).
2. **Checkpoint + anomaly wakes.** The team watcher/monitor emits **lead-waking** alerts
   (`triggerTurn:true`) at checkpoints (task_completed / plan_ready) and on anomalies (stuck /
   error / scope-violation / idle / gate-FAIL). Gate-*pass* is not a wake. Wakes must be
   **coalesced / rate-limited** (per team, per kind) so a busy team does not storm the lead.
3. **Inspection packet.** When woken, the alert carries a compact inspection packet: the worker's
   recent action-summary + `git diff` of its task branch (tiered per Q2 — full transcript only on
   suspicion).
4. **Intervention ladder.** The wake message includes the ladder (steer → message/reassign →
   safe-resumable abort) so the lead knows the options and decides each step. *Gap (audit):* `steer`/
   `message` map to the existing `swarm_team message` (delivered by steering), but **reassign**
   (task→pending) and **abort-one-worker** (task→pending) have **no lead-facing tool action today** —
   they must be built first (see `PLAN.md` Step 4).
5. **Watchdog (existing).** The deterministic monitor/watchdog stays the cheap liveness/anomaly
   detector; it does **not** judge quality (that is the lead's job on wake).

## 6. Constraints & non-goals

- **Do NOT push** without an explicit user request + confirmation.
- **No** new always-on LLM supervisor agent (Q1).
- **No** wall-clock abort as the primary mechanism (user rejected); abort only as a safe-resumable
  last resort (Q4).
- One-shot stays foreground/batch (Q6).
- **Real-model testing is local-interactive, not a CI gate.** The one-shot real-model campaign was
  removed from CI on 2026-12-24 (a `pi -p` lead blocks in the foreground run and cannot be woken →
  deadlock). This design (model C) targets **interactive** sessions; CI runs deterministic checks
  only. See `docs/ROADMAP.md` "Verification status".
- Safe-resumable aborts: task → pending (resumable), per *"Resume Means Resume"* (arXiv 2608.03836);
  note *"Stop Means Stop"* (arXiv 2607.14166) shows abort/timeout primitives are often **not**
  enforced — so the design prefers supervision + resumable state over relying on hard aborts.

## 7. Research backing (selected)

- *"Stop Wasting Your Tokens"* (arXiv 2510.26585): an LLM-free adaptive filter triggers supervision
  only at critical junctures; monitoring every interaction is prohibitive.
- *"Drift Monitor"* (arXiv 2612.06122): rationing smarter-model calls saves 73–82%.
- *"LEASH"* (arXiv 2610.22280): weak-to-strong escalation with a cheap per-step uncertainty signal.
- *"Who Watches the Watcher?"* (ICLR 2027): online monitor (cheap) + offline audit (deep); cascade
  where it pays; the monitor alone catches fewer failures (4/15) than the audit (11/15) → the lead's
  deep inspection is essential, the watchdog alone is not enough.
- SentinelAgent (arXiv 2505.24201), COCO (arXiv 2508.13815): dedicated monitors built
  event-driven / non-blocking / minimal-overhead (not always-on heavy LLMs).
- *"Stop Means Stop"* (arXiv 2607.14166), *"Resume Means Resume"* (arXiv 2608.03836): abort/timeout
  primitives are often unenforced; resume semantics matter.
- Supervisor pattern is standard (LangChain/Arize): the supervisor "reviews results, decides whether
  to accept, retry, or reassign". ResearStudio (ACL 2025): fire-and-forget is flawed; real-time
  control is the fix.