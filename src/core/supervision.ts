/**
 * Supervision helpers (SPEC.md "Supervision / lead-freedom").
 *
 * Step 2 keeps a background lead from being storm ed by checkpoint/anomaly wakes: a coalescer
 * rate-limits them per kind. Step 3 will add the inspection-packet builder here.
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