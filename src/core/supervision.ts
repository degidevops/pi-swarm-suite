/**
 * Supervision helpers (SPEC.md "Supervision / lead-freedom").
 *
 * Step 2 keeps a background lead from being storm ed by checkpoint/anomaly wakes: a coalescer
 * rate-limits them per kind. Step 3 builds the compact inspection packet (summary + task-branch
 * diff) so the lead can see the worker's actual changes when woken.
 */

/**
 * Rate-limit wakes per kind. Returns a predicate that is `true` the first time a `kind` is seen and
 * then only again once `cooldownMs` has elapsed for that kind, so a burst of same-kind events
 * (e.g. several tasks finishing at once) produces at most one lead wake per window. `cooldownMs <= 0`
 * disables coalescing (every event is allowed). Kinds are independent. Pure factory — unit-tested in
 * `test/supervision.test.ts`.
 */
export function makeWakeCoalescer(cooldownMs: number): (kind: string) => boolean {
  const last = new Map<string, number>();
  return (kind: string): boolean => {
    const now = Date.now();
    if (cooldownMs > 0 && now - (last.get(kind) ?? 0) < cooldownMs) return false;
    last.set(kind, now);
    return true;
  };
}

const DIFF_TRUNCATED = "\n… (diff truncated — see /swarm tail)";

/**
 * Build a compact inspection packet for a supervision wake (SPEC.md Step 3, Q2 tiering): a one-line
 * summary plus — by default — the worker's task-branch diff, so the lead sees the actual changes
 * instead of a bare "task done". Truncates to `maxChars` (the diff loses its tail first, the summary
 * is always kept). Pure — unit-tested in `test/supervision.test.ts`.
 */
export function buildInspectionPacket(summary: string, diff: string | undefined, maxChars = 4000): string {
  if (!diff || !diff.trim()) return summary;
  const budget = maxChars - summary.length - 2; // "\n\n" separator
  if (budget <= 0) return summary;
  const body = diff.length > budget ? diff.slice(0, Math.max(0, budget - DIFF_TRUNCATED.length)) + DIFF_TRUNCATED : diff;
  return `${summary}\n\n${body}`;
}