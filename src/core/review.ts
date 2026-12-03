import { truncate } from "./util.ts";

export function buildReviewPrompt(i: { team: string; taskId: string; subject: string; description: string; diff: string; notes?: string }): string {
  return [
    `You are an independent code reviewer for team "${i.team}". You did NOT write this change. You are READ-ONLY: do not modify files.`,
    `## Task ${i.taskId}: ${i.subject}\n${i.description}`,
    `## Change under review (git diff)\n\`\`\`diff\n${truncate(i.diff || "(no diff available)", 30_000)}\n\`\`\``,
    i.notes ? `## Notes\n${i.notes}` : "",
    `## Your job\nCheck the change against the task: correctness, missed requirements, concurrency/error-handling bugs, unsafe or risky code, tests. Be concrete (file:line).\nYour VERY LAST LINE must be exactly \`VERDICT: PASS\` or \`VERDICT: FAIL\` (nothing after it). Use FAIL only for real defects that must be fixed; list them above the verdict.`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export type Verdict = "pass" | "fail" | "unknown";

/**
 * RT-12: only a STANDALONE FINAL LINE counts. A refusal that merely mentions
 * "VERDICT: PASS" in prose (or a verdict followed by more text) must NOT approve.
 */
export function parseVerdict(text: string): Verdict {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line) continue; // trailing blank lines are fine
    const m = /^VERDICT:\s*(PASS|FAIL)$/i.exec(line);
    return m ? (m[1].toUpperCase() === "PASS" ? "pass" : "fail") : "unknown";
  }
  return "unknown";
}
