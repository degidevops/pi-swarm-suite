# PLAN — Supervision architecture implementation

Design: see `SPEC.md` (Q1–Q6 approved; step-0 spike verified the wake mechanism).
Revised after audit (2026-12-24): added Step 4 (intervention mechanisms — the ladder's `reassign` /
`abort-worker` rungs have no lead-facing action today), coalescing folded into Step 2, and the
session-detection dependency called out in Step 1.

**State / prereqs**
- Fix A (scope-aware claiming) committed + pushed as `a9b0063`; supervision docs as `0ead666`.
- **Constraint: do NOT push** without an explicit user request + confirmation.
- **CI change (2026-12-24):** the `realtest` one-shot job was removed from
  `.github/workflows/pi-check.yml` (one-shot deadlock risk). Real-model / supervision testing is
  **local-interactive**; CI keeps deterministic jobs (unit / pi-headless / dogfood / redteam).
  Steps 1–6 below target interactive sessions.
- Work in small verified steps; run `npm run check` between steps.

---

## Step 1 — Background-by-default for interactive team runs
- Change the `swarm_team` `promptGuidelines` (`src/modes/team.ts:772`), the `run` `promptSnippet`,
  and the `swarm_team` bullet in `src/core/prompt.ts`: in an **interactive** session prefer
  `background:true` so the lead stays free; **one-shot stays foreground**.
- ⚠️ **Dependency:** this only helps if interactive vs one-shot can be told apart (open question
  below). Until resolved, treat this as best-effort **guidance**, not a hard default flip — flipping
  the `background` default would break one-shot runs (job lost when the turn ends).
- Verify: prompt section still builds (`test/prompt.test.ts`); `node scripts/diagnose-prompt.mjs`.

## Step 2 — Checkpoint + anomaly wakes (`triggerTurn:true`) + coalescing
- Extend the team watcher (`src/modes/team.ts:324`) and/or the monitor to emit **lead-waking**
  alerts at checkpoints (task_completed / plan_ready) and on anomalies (stuck / error /
  scope-violation / idle / gate-FAIL). Gate-*pass* is not a wake.
- Plumb a wake flag through `Runtime.alert` → `onAlert` → `notifyAlert` so these use
  `triggerTurn:true` (today only urgent "message" and job-done wake; "stalled" is `triggerTurn:false`).
- **Coalesce / rate-limit wakes** (per team, per kind) so a busy team does not storm the lead
  (e.g. one wake per N seconds, or collapse repeated same-kind events); also dedupe against the
  existing urgent-teammate-mail wake (avoid double-wake).
- Verify: unit test for alert emission + coalescing; e2e (fake pi) that a checkpoint wakes the lead.

## Step 3 — Inspection packet
- When woken by a checkpoint/anomaly, include a compact packet: the worker's action-summary
  (worklog/transcript tail) + `git diff` of its task branch.
- Confirm the data sources are reachable from the lead's side for **resident** workers (task branch
  `swarm/<team>/<id>` in the mate's home worktree; worklog/transcript path).
- Tiered (Q2): summary + diff by default; full transcript only when suspicious (gate fail / scope
  violation / repeated error).
- Verify: unit test for the packet builder (pure fn); e2e.

## Step 4 — Intervention mechanisms (NEW — prerequisite for the ladder)
The ladder (Q4=B) needs lead-facing actions that **do not exist today** (audit finding: no `reassign`,
no per-worker `abort` anywhere in `src/`). Add them as `swarm_team` actions (or a small new tool):
- **`reassign`** — set a task back to `pending` (clear `owner`) so another mate can claim it. Must
  respect scope-aware claiming (Fix A) and be safe while the current worker is mid-turn (steer/stop
  it first).
- **`abort worker`** — abort ONE worker's current turn and set its task back to `pending`
  (safe-resumable, per SPEC §6). NOT the team-wide `stop`. Go through `Runtime` (invariant 10:
  never touch a process directly).
- Verify: unit tests for the new actions (task→pending transitions); e2e that the lead can
  reassign/abort a single worker without stopping the whole team.

## Step 5 — Intervention ladder guidance
- The wake message includes the ladder (Q4=B) referencing the Step-4 actions:
  `1) steer (swarm_team message) → 2) reassign / message → 3) abort worker (last resort)`.
- Verify: prompt/text assertions.

## Step 6 — One-shot stays foreground (Q6=A)
- Confirm guidance + behavior: one-shot (`pi -p`) runs the team to completion in-process; no
  background/supervision.
- Verify: e2e one-shot path unchanged.

---

## Testing strategy
- Vitest unit tests for every new pure function (packet builder, alert classification/coalescing,
  ladder text) and the new `swarm_team` actions (reassign, abort-worker).
- e2e against `test/fixtures/fake-pi.mjs` for the wake flow (checkpoint → lead woken → inspects →
  intervenes) and for reassign/abort of a single worker.
- Keep `test/prompt.test.ts` green; run `scripts/diagnose-prompt.mjs` after prompt changes.
- `npm run check` after each step.

## Risks / open questions
- **Session detection (hard dependency for Step 1):** how does the tool/model know the session is
  one-shot vs interactive? pi may not expose it (may need an env var / flag). **OPEN — resolve it or
  keep Step 1 as best-effort guidance.**
- **Token cost:** inspection packets add tokens → keep the default tier small (summary + diff).
- **Reassign/abort safety:** must not corrupt task state or leave a worker mid-write (Step 4).

## Out of scope (for now)
- New always-on supervisor agent (Q1 rejected).
- Wall-clock abort as the primary mechanism (rejected).
- Windows support, publish (#11), etc. — see `docs/ROADMAP.md`.