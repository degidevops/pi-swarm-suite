/**
 * Resident hygiene (N-2): recycle long-lived workers to prevent unbounded context growth.
 *
 * A resident worker (one pi process serving many turns of the same task) accumulates
 * context across turns. After enough tasks or tokens, we recycle it: close the old
 * worker, start a fresh one, and hand over a bounded summary of recent work so the
 * new worker doesn't start from zero.
 */

export interface ResidentStats {
  /** Number of turns/tasks this resident has completed. */
  tasks: number;
  /** Total tokens (input + output) across all turns. */
  tokens: number;
}

export const emptyResidentStats = (): ResidentStats => ({ tasks: 0, tokens: 0 });

/**
 * Decide whether a resident should be recycled based on config thresholds.
 * Returns true if any configured threshold is reached (or exceeded).
 */
export function needsRecycle(
  stats: ResidentStats,
  cfg?: { maxTasks?: number; maxTokens?: number; recycleOn?: "tasks" | "tokens" | "both" },
): boolean {
  if (!cfg) return false; // disabled
  const mode = cfg.recycleOn ?? "both";
  if ((mode === "tasks" || mode === "both") && cfg.maxTasks !== undefined && stats.tasks >= cfg.maxTasks) {
    return true;
  }
  if ((mode === "tokens" || mode === "both") && cfg.maxTokens !== undefined && stats.tokens >= cfg.maxTokens) {
    return true;
  }
  return false;
}

/**
 * Build a bounded handover summary from recent task outputs.
 * The summary is prepended to the next task so the new worker has context.
 */
export function buildHandover(recentOutputs: string[], maxChars = 4000): string {
  if (recentOutputs.length === 0) return "";
  const joined = recentOutputs.join("\n\n---\n\n");
  if (joined.length <= maxChars) {
    return `## Handover from previous worker\n\n${joined}\n\n## End of handover\n\n`;
  }
  // Truncate with ellipsis, preserving the most recent output at the end.
  let truncated = joined;
  let ellipsis = "";
  while (truncated.length > maxChars - 100) {
    // Drop the oldest output (first) and add ellipsis.
    const idx = truncated.indexOf("\n\n---\n\n");
    if (idx === -1) break;
    truncated = truncated.slice(idx + 7);
    ellipsis = "... (earlier turns omitted) ...\n\n";
  }
  return `## Handover from previous worker\n\n${ellipsis}${truncated}\n\n## End of handover\n\n`;
}