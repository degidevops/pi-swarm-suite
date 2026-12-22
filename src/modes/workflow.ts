import * as fs from "node:fs";
import * as path from "node:path";
import { Type, type Static } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Runtime } from "../runtime.ts";
import { Journal } from "../core/journal.ts";
import { runPool } from "../core/pool.ts";
import { HARD_MAX_CONCURRENCY } from "../core/config.ts";
import { assertSafeName, isSafeName, formatTokens, formatUsd, renderTemplate, sha1, truncate } from "../core/util.ts";
import { commitAll, createWorktree, headSha, removeWorktree, repoRoot, safeDeleteBranch } from "../core/git.ts";
import { prepareWorkflowArgs } from "../core/args.ts";
import { renderCallFor, renderResultText } from "../ui.ts";

const StageSchema = Type.Object({
  id: Type.String({ description: "Unique stage id (letters, digits, - or _)" }),
  kind: Type.Union([Type.Literal("fanout"), Type.Literal("single")], {
    description: "fanout: one worker per item in parallel. single: one worker (use for reduce/verify).",
  }),
  template: Type.String({ description: "Prompt. Placeholders: {item} {index} {results} (output of `from` stage) {input}" }),
  items: Type.Optional(Type.Array(Type.String(), { description: "fanout only: the items to fan out over (max 200)" })),
  from: Type.Optional(Type.String({ description: "Earlier stage id whose outputs become {results} (default: previous stage)" })),
  agent: Type.Optional(Type.String({ description: "Role name defined with swarm_agent. Give this OR systemPrompt (a role is required when the project uses custom roles)." })),
  systemPrompt: Type.Optional(Type.String({ description: "Inline role instead of a swarm_agent file: the system prompt for this stage's workers. Use it when swarm_agent define is failing." })),
  tools: Type.Optional(Type.Array(Type.String(), { description: "Tool allowlist for an inline role (read, grep, find, ls; add edit, write for writers)." })),
  model: Type.Optional(Type.String()),
  concurrency: Type.Optional(Type.Number()),
  worktree: Type.Optional(Type.Boolean({ description: "fanout only: run each item in its own git worktree/branch (for write-heavy fan-out). Branches are reported, never merged." })),
  onFanoutFailure: Type.Optional(Type.Union([Type.Literal("continue"), Type.Literal("stop"), Type.Literal("retry-failed")], {
    description: 'What to do when fan-out items fail. "retry-failed" (default): retry each failed item once, then stop the run if any still failed — a reduce stage fed mostly "(no result)" is worthless. "stop": stop at the first fan-out failure. "continue": feed whatever succeeded to the next stage.',
  })),
});

export const WorkflowParams = Type.Object({
  stages: Type.Array(StageSchema, { minItems: 1, maxItems: 12 }),
  input: Type.Optional(Type.String({ description: "Shared text available to every stage as {input}" })),
  runId: Type.Optional(Type.String({ description: "Resume an earlier run: completed steps are replayed from the journal for free" })),
  background: Type.Optional(Type.Boolean({ description: "Do not block; you are notified with the result when the run settles" })),
});
type Params = Static<typeof WorkflowParams>;
export type Stage = Static<typeof StageSchema>;

/** Pure validation, unit-tested. Returns a list of human-readable problems. */
export function validateWorkflow(stages: Stage[]): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  stages.forEach((s, idx) => {
    if (!isSafeName(s.id)) errors.push(`stage ${idx + 1}: invalid id ${JSON.stringify(s.id ?? null)} (missing, or not letters/digits/-/_ within 48 chars)`);
    if (seen.has(s.id)) errors.push(`stage ${idx + 1}: duplicate id "${s.id}"`);
    if (s.kind !== "fanout" && s.kind !== "single") errors.push(`stage "${s.id}": kind must be "fanout" or "single" (got ${JSON.stringify(s.kind ?? null)})`);
    if (typeof s.template !== "string" || !s.template.trim()) errors.push(`stage "${s.id}": template is empty or missing (the prompt; placeholders {item} {results} {input})`);
    if (s.kind === "fanout") {
      if (!s.items?.length) errors.push(`stage "${s.id}": fanout needs a non-empty items array INSIDE the stage object — put items next to id/kind/template, e.g. { "id": "${s.id}", "kind": "fanout", "items": ["src/a.ts", "src/b.ts"], "template": "Audit {item}" } (keys received for this stage: ${Object.keys(s).join(", ") || "nothing"}; top-level items are NOT read — they belong in each fanout stage)`);
      else if (s.items.length > 200) errors.push(`stage "${s.id}": at most 200 items`);
    } else if (s.items?.length) errors.push(`stage "${s.id}": items are only valid for fanout`);
    if (s.worktree && s.kind !== "fanout") errors.push(`stage "${s.id}": worktree is only valid for fanout`);
    if (s.from !== undefined && !seen.has(s.from)) errors.push(`stage "${s.id}": from "${s.from}" must be an earlier stage (stages seen so far: ${[...seen].join(", ") || "none"} — use one of those ids, or omit "from")`);
    seen.add(s.id);
  });
  return errors;
}

function newRunId(): string {
  return `wf-${Date.now().toString(36)}`;
}

interface Step {
  o: string;
  b?: string;
}

async function runWorkflow(rt: Runtime, p: Params, signal: AbortSignal | undefined, note: (m: string) => void): Promise<{ text: string; details: Record<string, unknown> }> {
  const errors = validateWorkflow(p.stages);
  if (errors.length) throw new Error(`Invalid workflow:\n- ${errors.join("\n- ")}`);
  for (const s of p.stages) rt.agentFor(s, `inline:${s.id}`);
  const root = p.stages.some((s) => s.worktree) ? await repoRoot(rt.cwd) : undefined;
  if (p.stages.some((s) => s.worktree) && !root) throw new Error("worktree stages require a git repository.");

  const runId = p.runId ? assertSafeName(p.runId, "runId") : newRunId();
  const dir = path.join(rt.cwd, ".pi", "swarm", "runs", runId);
  fs.mkdirSync(dir, { recursive: true });
  const journal = new Journal(path.join(dir, "journal.jsonl"));
  const replayedAtStart = journal.size;
  let replayed = 0;
  let executed = 0;
  const failures: string[] = [];
  const branches: string[] = [];

  const stageOutput = new Map<string, string>();
  let lastId = "";
  // F-6: journal keys include the repo head at run start, so resuming after the code changed
  // re-executes steps instead of replaying results computed against an older tree.
  const runHead = root ? ((await headSha(root)) ?? "") : "";

  for (const s of p.stages) {
    if (signal?.aborted || rt.ledger.exceeded()) break;
    const fromText = stageOutput.get(s.from ?? lastId) ?? "";
    const limit = Math.min(s.concurrency ?? rt.config.maxConcurrency, rt.config.maxConcurrency, HARD_MAX_CONCURRENCY);

    const runStep = async (prompt: string, index: number): Promise<string | undefined> => {
      const key = `${s.id}:${index}:${sha1(`${prompt}|${s.agent ?? ""}|${s.systemPrompt ?? ""}|${(s.tools ?? []).join(",")}|${s.model ?? ""}|${s.worktree ? "wt" : ""}|${s.worktree ? runHead : ""}`)}`;
      const cached = journal.get(key);
      if (cached !== undefined) {
        const step = JSON.parse(cached) as Step;
        replayed++;
        if (step.b) branches.push(step.b);
        return step.o;
      }
      let cwd = rt.cwd;
      let wtPath: string | undefined;
      let branch: string | undefined;
      let kept: string | undefined;
      if (s.worktree && root) {
        const wt = await createWorktree(root, `wf-${runId}-${s.id}-${index}`, `swarm/wf/${runId}-${s.id}-${index}`);
        cwd = wt.path;
        wtPath = wt.path;
        branch = wt.branch;
      }
      try {
        const res = await rt.run({ label: `${s.id}#${index + 1}`, task: prompt, agent: rt.agentFor(s, `inline:${s.id}`), model: s.model, cwd, signal });
        if (res.status !== "ok") {
          failures.push(`${s.id}#${index + 1}: ${res.error ?? res.status}`);
          return undefined;
        }
        if (wtPath && branch && (await commitAll(wtPath, `swarm(workflow ${runId}): ${s.id}#${index + 1}`))) {
          kept = branch;
          branches.push(branch);
        }
        executed++;
        journal.set(key, JSON.stringify({ o: res.output, b: kept } satisfies Step));
        return res.output;
      } finally {
        if (root && wtPath) {
          await removeWorktree(root, wtPath);
          if (branch && !kept) await safeDeleteBranch(root, branch, (await headSha(root)) ?? "HEAD"); // F-9
        }
      }
    };

    const vars = { input: p.input ?? "", results: truncate(fromText, 40_000) };
    if (s.kind === "fanout") {
      const items = s.items ?? [];
      note(`stage ${s.id}: fan-out over ${items.length} item(s), concurrency ${limit}`);
      const mkPrompt = (item: string, i: number) => renderTemplate(s.template, { ...vars, item, index: String(i) });
      const outs = await runPool(items, limit, (item, i) => runStep(mkPrompt(item, i), i), signal);
      // F-6: a reduce stage fed mostly "(no result)" is worthless. Default policy retries each
      // failed item once (failed steps are never journaled, so a retry really re-runs) and stops
      // the run when failures persist; "stop" stops at the first failure; "continue" feeds on.
      const policy = s.onFanoutFailure ?? "retry-failed";
      let failed = items.map((_, i) => i).filter((i) => outs[i] === undefined);
      if (policy !== "continue" && failed.length) {
        if (policy === "retry-failed") {
          note(`stage ${s.id}: ${failed.length} failed item(s), retrying once`);
          const retried = await runPool(failed, limit, (i) => runStep(mkPrompt(items[i], i), i), signal);
          for (const [k, i] of failed.entries()) outs[i] = retried[k];
          failed = failed.filter((i) => outs[i] === undefined);
        }
        if (failed.length) {
          note(`stage ${s.id}: ${failed.length} item(s) still failing (onFanoutFailure=${policy}) — stopping the run; resume with runId="${runId}" once the cause is fixed`);
          failures.push(`${s.id}: ${failed.length} of ${items.length} item(s) failed (onFanoutFailure=${policy})`);
          lastId = s.id;
          break;
        }
      }
      stageOutput.set(s.id, items.map((item, i) => `### ${item}\n${outs[i] !== undefined ? truncate(outs[i] as string, 8000) : "(no result)"}`).join("\n\n"));
    } else {
      note(`stage ${s.id}: single`);
      const out = await runStep(renderTemplate(s.template, vars), 0);
      stageOutput.set(s.id, out ?? "(no result)");
    }
    lastId = s.id;
  }

  const u = rt.ledger.snapshot();
  const done = p.stages.filter((s) => stageOutput.has(s.id)).length;
  const finalOut = stageOutput.get(lastId) ?? "(no output)";
  const incomplete = failures.length > 0 || done < p.stages.length;
  const uniq = [...new Set(branches)].sort();
  const text =
    `${truncate(finalOut, 30_000)}\n\n— run ${runId}: ${done}/${p.stages.length} stages · ${executed} step(s) executed, ${replayed} replayed from journal (${replayedAtStart} journaled before this call)\n` +
    `— ${formatUsd(u.cost)} · ↑${formatTokens(u.input)} ↓${formatTokens(u.output)}` +
    (uniq.length ? `\n— branches (not merged): ${uniq.join(", ")}` : "") +
    (failures.length ? `\n⚠ ${failures.length} failed step(s):\n${failures.slice(0, 10).map((f) => `  - ${f}`).join("\n")}` : "") +
    (incomplete ? `\nResume with runId="${runId}" (completed steps are free).` : "\n\nThe workflow is complete. Report this result to the user now in plain text and stop — do not call any more tools for this task.");
  return { text, details: { runId, executed, replayed, failures: failures.length, branches: uniq } };
}

export function workflowTool(getRt: (cwd: string) => Runtime): ToolDefinition<typeof WorkflowParams, Record<string, unknown>> {
  return {
    name: "swarm_workflow",
    label: "Swarm: workflow",
    description:
      "Run a declarative multi-stage workflow: fan out workers over many items in parallel (optionally one git worktree per item), then reduce/verify with a single worker. Every completed step is journaled, so an interrupted run resumes without re-spending tokens (pass runId). background:true returns immediately and notifies you with the result. Each stage needs a role: `agent` defined with swarm_agent, or an inline `systemPrompt` + `tools`. Best for audits, migrations, large reviews.",
    promptSnippet:
      'swarm_workflow({ stages: [{ id: "audit", kind: "fanout", systemPrompt: "You audit code. Cite file:line.", tools: ["read","grep"], items: ["src/a.ts", "src/b.ts"], template: "Audit {item}" }, { id: "report", kind: "single", systemPrompt: "You summarize findings.", template: "Summarize: {results}" }] })',
    promptGuidelines: [
      "Use swarm_workflow for large fan-out (many files/modules) followed by a reduce or cold-verify stage. Fanout workers should be read-only unless the stage sets worktree:true. To resume after an interruption, call again with the same runId.",
    ],
    parameters: WorkflowParams,
    prepareArguments: prepareWorkflowArgs as never,
    renderCall: renderCallFor<Params>("swarm_workflow", (a) => `${a.stages.map((s) => s.id).join(" → ")}${a.background ? " (background)" : ""}${a.runId ? ` resume ${a.runId}` : ""}`),
    renderResult: renderResultText,
    async execute(_id, p: Params, signal, onUpdate, ctx) {
      const rt = getRt(ctx.cwd);
      if (p.background) {
        const errors = validateWorkflow(p.stages);
        if (errors.length) throw new Error(`Invalid workflow:\n- ${errors.join("\n- ")}`);
        const runId = p.runId ? assertSafeName(p.runId, "runId") : newRunId();
        const job = rt.startJob("workflow", `workflow:${runId}`, async (jobSignal) => (await runWorkflow(rt, { ...p, runId }, jobSignal, () => undefined)).text);
        return { content: [{ type: "text", text: `Started ${job.id} (run ${runId}) in the background. You will be notified with the result — but only while this session stays alive; in a one-shot session (pi -p) the run is lost when your turn ends, so prefer a foreground run there. Resume later with runId="${runId}" if needed.` }], details: { runId, job: job.id } };
      }
      const r = await runWorkflow(rt, p, signal, (m) => onUpdate?.({ content: [{ type: "text", text: m }], details: {} }));
      return { content: [{ type: "text", text: r.text }], details: r.details };
    },
  };
}
