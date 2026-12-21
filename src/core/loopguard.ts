/**
 * Anti-loop circuit breakers (AUDIT-0.8-realmodel H-2).
 *
 * Weak models can repeat the same failing tool call dozens of times instead of
 * recovering. Evidence: CI run 47979328632 — 80 identical `swarm_agent` calls,
 * every one rejected (`Invalid role name ""`), burning the whole 900 s budget
 * with zero recovery. Two breakers share this module:
 *
 * 1. LEAD side — {@link withLoopGuard} wraps a registered tool so N consecutive
 *    identical failures call `ctx.abort()` and throw an actionable error.
 * 2. WORKER side — `ActivityTracker`/`assess` in `src/core/monitor.ts` count
 *    consecutive identical tool errors from event streams; `Runtime`'s watchdog
 *    kills the worker when the count reaches `monitor.maxRepeats`.
 *
 * Pure and dependency-free so it is cheap to unit-test.
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";

/** Consecutive identical tool errors before the lead-side breaker trips. */
export const LEAD_LOOP_MAX_REPEATS = 4;

export class ToolLoopGuard {
  private lastKey?: string;
  private streak = 0;

  /**
   * Record one failed call. Only CONSECUTIVE identical failures (same tool,
   * same first-200-chars error text) count; anything else resets the streak.
   * Returns the streak after this failure.
   */
  fail(toolName: string, errorText: string): number {
    const key = `${toolName}\u0000${errorText.slice(0, 200)}`;
    if (key === this.lastKey) this.streak += 1;
    else {
      this.lastKey = key;
      this.streak = 1;
    }
    return this.streak;
  }

  /** Any different failure or a success resets the streak. */
  ok(): void {
    this.lastKey = undefined;
    this.streak = 0;
  }

  get count(): number {
    return this.streak;
  }
}

/**
 * Wrap a tool definition so identical consecutive failures trip the breaker:
 * after `maxRepeats` identical errors the agent run is aborted (`ctx.abort()`)
 * and the thrown error says why, instead of the model retrying forever.
 * Successes and different errors reset the streak.
 */
export function withLoopGuard<TParams extends TSchema, TDetails>(
  def: ToolDefinition<TParams, TDetails>,
  guard: ToolLoopGuard,
  maxRepeats: number = LEAD_LOOP_MAX_REPEATS,
): ToolDefinition<TParams, TDetails> {
  const inner = def.execute.bind(def);
  return {
    ...def,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      try {
        const res = await inner(toolCallId, params, signal, onUpdate, ctx);
        guard.ok();
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const n = guard.fail(def.name, msg);
        if (n >= maxRepeats) {
          try {
            ctx.abort();
          } catch {
            /* abort is best-effort; the thrown error ends the call anyway */
          }
          throw new Error(
            `CIRCUIT OPEN: ${def.name} failed with the same error ${n} times in a row ` +
              `(last: ${msg.slice(0, 300)}). The agent run was aborted to stop the loop. ` +
              `Read the error above, change the arguments, and call the tool again in a new turn.`,
          );
        }
        throw err;
      }
    },
  };
}