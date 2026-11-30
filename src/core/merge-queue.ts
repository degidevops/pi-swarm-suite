import { branchExists, git, headSha, identityArgs } from "./git.ts";
import { formatGateFailure, runGates, type GateRun } from "./gates.ts";

/**
 * F-1: the merge queue. Task branches are merged one by one into an INTEGRATION branch inside a
 * scratch worktree — never directly into the user's branch, and never with an automatic
 * `--theirs` resolution (which silently discards non-conflicting changes from other branches).
 *
 * Guarantees:
 * - a conflicted branch is left unmerged (status "conflict"); nothing is auto-overwritten;
 * - after every accepted merge the gates run; a gate failure rolls the integration branch back
 *   to the state before that merge (status "rejected(gate)");
 * - the queue can stop (mergePolicy "stop") or skip (mergePolicy "skip") on rejection/conflict;
 * - the caller updates the user's branch only after the whole queue has run, so a failure in the
 *   middle never leaves half the branches in the user's working branch.
 */

export type MergeStatus = "merged" | "skipped" | "rejected(gate)" | "conflict" | "error";

export interface QueueEntry {
  taskId: string;
  branch: string;
}

export interface QueueOutcome {
  taskId: string;
  branch: string;
  status: MergeStatus;
  note?: string;
}

export interface MergeQueueResult {
  outcomes: QueueOutcome[];
  /** Gate evidence: one GateRun per accepted merge, in acceptance order. */
  gatesRun: GateRun[];
  /** Final commit of the integration branch (undefined when nothing was merged). */
  integrationSha?: string;
}

export interface MergeQueueOptions {
  /** Scratch worktree checked out on the (fresh) integration branch. */
  wtPath: string;
  entries: QueueEntry[];
  gates: string[];
  mergePolicy: "stop" | "skip";
  signal?: AbortSignal;
  onEvent?: (message: string) => void;
}

const tail = (s: string, n = 400): string => {
  const t = s.trim();
  return t.length <= n ? t : `…${t.slice(-n)}`;
};

export async function runMergeQueue(opts: MergeQueueOptions): Promise<MergeQueueResult> {
  const { wtPath, entries, gates, mergePolicy, signal } = opts;
  const id = await identityArgs(wtPath);
  const outcomes: QueueOutcome[] = [];
  const gatesRun: GateRun[] = [];
  let stopped = false;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i] as QueueEntry;
    if (signal?.aborted) {
      stopped = true;
      outcomes.push({ ...e, status: "skipped", note: "not attempted (aborted)" });
      continue;
    }
    if (stopped) {
      outcomes.push({ ...e, status: "skipped", note: `not attempted (queue stopped at ${entries[i - 1]?.branch ?? "?"})` });
      continue;
    }
    if (!(await branchExists(wtPath, e.branch))) {
      outcomes.push({ ...e, status: "skipped", note: "no branch (task made no changes)" });
      continue;
    }

    const prev = await headSha(wtPath);
    const r = await git(wtPath, [...id, "merge", "--no-ff", "--no-edit", e.branch]);
    if (r.code !== 0) {
      await git(wtPath, ["merge", "--abort"]);
      outcomes.push({ ...e, status: "conflict", note: `merge failed — nothing was overwritten: ${tail(r.stderr || r.stdout)}` });
      if (mergePolicy === "stop") stopped = true;
      continue;
    }

    let gate: GateRun | undefined;
    if (gates.length) {
      gate = await runGates(gates, wtPath, signal);
      if (!gate.ok) {
        // Roll the integration branch back to exactly where it was before this merge.
        await git(wtPath, ["reset", "--hard", "-q", prev as string]);
        await git(wtPath, ["clean", "-fdq"]);
        outcomes.push({ ...e, status: "rejected(gate)", note: formatGateFailure(gate) });
        if (mergePolicy === "stop") stopped = true;
        continue;
      }
      gatesRun.push(gate);
    }
    opts.onEvent?.(`merged ${e.branch}${gate ? " (gates passed)" : ""}`);
    outcomes.push({ ...e, status: "merged" });
  }

  const sha = outcomes.some((o) => o.status === "merged") ? await headSha(wtPath) : undefined;
  return { outcomes, gatesRun, integrationSha: sha };
}

const ICON: Record<MergeStatus, string> = { merged: "✓", skipped: "-", "rejected(gate)": "✗", conflict: "✗", error: "✗" };

/** Human-readable per-branch report lines. */
export function formatOutcomes(outcomes: QueueOutcome[]): string[] {
  return outcomes.map((o) => {
    const note = o.note ? ` — ${o.note.split("\n")[0]}` : "";
    return `${ICON[o.status]} ${o.branch}: ${o.status}${note}`;
  });
}
