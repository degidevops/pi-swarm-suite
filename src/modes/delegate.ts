import * as fs from "node:fs";
import * as path from "node:path";
import { Type, type Static } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Runtime } from "../runtime.ts";
import type { AgentDef, WorkerResult } from "../types.ts";
import { runPool } from "../core/pool.ts";
import { commitAll, createWorktree, headSha, removeWorktree, repoRoot, safeDeleteBranch } from "../core/git.ts";
import { formatTokens, formatUsd, renderTemplate, truncate } from "../core/util.ts";
import { addUsage, emptyUsage } from "../types.ts";
import { prepareCancelArgs, prepareDelegateArgs, prepareWaitArgs } from "../core/args.ts";
import { renderCallFor, renderResultText } from "../ui.ts";
import {
  beginDelegateRun,
  cancelDelegateRun,
  delegateArtifactsLine,
  delegateRunDir,
  finishDelegateRun,
  getDelegateRun,
  listDelegateRunSessions,
  loadDelegateStatus,
  recordDelegateActivity,
  setDelegateRunRunning,
  touchDelegateRun,
  type DelegateArtifacts,
  type DelegateFailureReason,
  type DelegateRun,
  type DelegateRunRequest,
  type DelegateRunStatus,
  type DelegateRunSummary,
  type DelegateTaskRequest,
  type DelegateTaskResult,
} from "../core/delegate-runs.ts";

const TaskParams = Type.Object({
  task: Type.String({ description: "Self-contained instructions for one worker. It cannot see this conversation." }),
  agent: Type.Optional(
    Type.String({
      description:
        "Role name: a project role from .pi/agents (wins), a user role, or one of the 5 built-in fallbacks (reviewer, researcher, planner, oracle, worker) when no project role has that name. Inline role/tools layer on top.",
    }),
  ),
  role: Type.Optional(Type.String({ description: "Define the role yourself: system-prompt text for this worker (appended to the named agent's prompt, or used alone when no agent is given). Write it to fit the task." })),
  tools: Type.Optional(Type.Array(Type.String(), { description: "Tool allowlist for this worker, overriding the agent's. Read-only: read, grep, find, ls (add bash to run checks). Writing: add edit, write." })),
  model: Type.Optional(Type.String({ description: "Override model (provider/model)" })),
  worktree: Type.Optional(Type.Boolean({ description: "Run in an isolated git worktree on its own branch (use for tasks that write files)" })),
});

export const DelegateParams = Type.Object({
  tasks: Type.Optional(Type.Array(TaskParams, { maxItems: 32, description: "Tasks to run in parallel (or sequentially with chain=true). Optional only when resumeFrom recovers the saved task list." })),
  chain: Type.Optional(Type.Boolean({ description: "Run sequentially; {previous} in a task is replaced by the previous output. Stops on first failure." })),
  async: Type.Optional(
    Type.Boolean({
      description: "Run in the background and return a runId immediately (default true in interactive TUI sessions; print/json sessions always run synchronously). Use swarm_delegate_wait / swarm_delegate_cancel to interact with a background run.",
    }),
  ),
  timeoutMinutes: Type.Optional(Type.Number({ minimum: 0.01, maximum: 1440, description: "Hard timeout for the whole run in minutes (max 1440). Default: delegate.asyncTimeoutMin (background) or delegate.syncTimeoutMin (sync)." })),
  thinkingLevel: Type.Optional(Type.String({ description: "Thinking level override for workers: off | minimal | low | medium | high | xhigh | max." })),
  showThinking: Type.Optional(Type.Boolean({ description: "Record thinking deltas in activity.jsonl (default false; keeps artifacts small)." })),
  cwd: Type.Optional(Type.String({ description: "Base working directory for the workers (resolved relative to the session cwd). Default: session cwd." })),
  resumeFrom: Type.Optional(Type.String({ description: "Resume a failed/cancelled run: new runId, copies its session file(s), optional `task` is appended as additional guidance." })),
  task: Type.Optional(Type.String({ description: "With resumeFrom: additional guidance appended to the resumed task instruction." })),
});
type Params = Static<typeof DelegateParams>;

const WaitParams = Type.Object({
  runId: Type.String({ description: "The runId returned by a background swarm_delegate call." }),
  timeoutSec: Type.Optional(Type.Number({ minimum: 1, maximum: 300, description: "How long to wait in seconds (default 10, max 300)." })),
});
type WaitParams = Static<typeof WaitParams>;

const CancelParams = Type.Object({
  runId: Type.String({ description: "The runId of the background swarm_delegate run to cancel." }),
});
type CancelParams = Static<typeof CancelParams>;

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Clamp a numeric parameter into [min, max]; NaN falls back to `fallback`. */
function clampNum(v: number | undefined, fallback: number, min: number, max: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? v : fallback;
  return Math.max(min, Math.min(max, n));
}

function receivedKeys(o: unknown): string {
  return o && typeof o === "object" ? Object.keys(o as Record<string, unknown>).join(", ") || "none" : "none";
}

/** Compact one worker event for activity.jsonl. */
function summarizeEvent(label: string, ev: unknown, showThinking: boolean): Record<string, unknown> {
  const e = (ev ?? {}) as Record<string, unknown>;
  const type = typeof e.type === "string" ? e.type : "event";
  if (type === "tool_execution_start" || type === "tool_execution_end") {
    return {
      type: "tool",
      label,
      event: type,
      tool: typeof e.toolName === "string" ? e.toolName : undefined,
      toolCallId: typeof e.toolCallId === "string" ? e.toolCallId : undefined,
    };
  }
  if (type === "message_update") {
    const delta = typeof e.delta === "string" ? e.delta : undefined;
    if (showThinking && delta) return { type: "thinking", label, text: truncate(delta, 500) };
    return { type: "output", label, event: type };
  }
  if (type === "message_end") {
    const msg = (e.message ?? {}) as { role?: string; content?: unknown };
    const text =
      typeof msg.content === "string"
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content
              .map((c) => (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : ""))
              .join("")
          : "";
    return { type: "output", label, event: type, role: msg.role, text: truncate(text, 500) };
  }
  return { type: "event", label, event: type };
}

/** Human-readable summary text: out.md body + artifact paths. */
export function formatDelegateSummary(summary: DelegateRunSummary): string {
  return `${summary.text}\n\n${delegateArtifactsLine(summary.artifacts)}`;
}

function artifactLine(a: DelegateArtifacts): string {
  return delegateArtifactsLine(a);
}

interface TaskSpec extends DelegateTaskRequest {}

export function delegateTool(getRt: (cwd: string) => Runtime): ToolDefinition<typeof DelegateParams, Record<string, unknown>> {
  return {
    name: "swarm_delegate",
    label: "Swarm: delegate",
    description:
      "Delegate tasks to isolated subagent workers (separate pi processes with their own context). One call runs many tasks in parallel; set chain=true for a sequential pipeline. Each task names its role: built-in agents (reviewer, researcher, planner, oracle, worker) work with no setup; a project role defined with swarm_agent (.pi/agents, wins) or an inline role/tools on the task takes precedence. In interactive sessions the call runs in the background by default: it returns a runId immediately and a notification wakes you when the run settles; pass async:false to block. Use swarm_delegate_wait / swarm_delegate_cancel to wait on or stop a background run. Hand off with objective, boundaries and output format; workers cannot see this conversation.",
    promptSnippet:
      'swarm_delegate({ tasks: [{ task: "Review src/auth.ts for race conditions", agent: "reviewer" }, { task: "Count TODOs in src/", role: "You count TODO comments. Read-only.", tools: ["read", "grep", "find", "ls"] }] })',
    promptGuidelines: [
      "Use swarm_delegate for 1-3 quick, focused, self-contained tasks; for multi-file audits, batch research (>3 items) or report aggregation, use swarm_workflow; for feature implementation or module coordination, use swarm_team.",
      "Role priority: a project role defined with swarm_agent (.pi/agents) wins; an inline role/tools layers on it; swarm_delegate falls back to the 5 built-in roles (reviewer, researcher, planner, oracle, worker) when no project role has that name. Every task must state objective, boundaries (files you own / do not touch) and output format.",
      "In interactive sessions swarm_delegate runs in the background by default (returns runId; a notification wakes you when it settles; pass async:false to block); in print/json it always runs synchronously. Give writing roles worktree: true. Never let two parallel tasks edit the same files. Use swarm_delegate_wait({ runId }) / swarm_delegate_cancel({ runId }) on background runs; resume a failed/cancelled run with resumeFrom.",
    ],
    parameters: DelegateParams,
    prepareArguments: prepareDelegateArgs as never,
    renderCall: renderCallFor<Params>("swarm_delegate", (a) => `${a.tasks?.length ?? (a.resumeFrom ? "resume" : "0")} task(s)${a.chain ? " chained" : " parallel"}${a.async ? " · background" : ""}`),
    renderResult: renderResultText,
    async execute(_id, params: Params, signal, onUpdate, ctx) {
      const rt = getRt(ctx.cwd);
      const p = params as Params;
      const received = receivedKeys(p);

      if (p.thinkingLevel !== undefined && !THINKING_LEVELS.includes(p.thinkingLevel as (typeof THINKING_LEVELS)[number])) {
        throw new Error(`thinkingLevel must be one of ${THINKING_LEVELS.join(", ")} (received "${String(p.thinkingLevel)}").`);
      }

      let baseCwd = rt.cwd;
      if (p.cwd !== undefined && p.cwd !== "") {
        baseCwd = path.resolve(rt.cwd, p.cwd);
        let isDir = false;
        try {
          isDir = fs.statSync(baseCwd).isDirectory();
        } catch {
          isDir = false;
        }
        if (!isDir) throw new Error(`cwd "${p.cwd}" is not an existing directory (resolved to ${baseCwd}).`);
      }

      let tasks: TaskSpec[] = (p.tasks ?? []).map((t) => ({ ...t }));
      if (tasks.length) {
        const empty = tasks.findIndex((t) => typeof t.task !== "string" || !t.task.trim());
        if (empty >= 0) {
          throw new Error(
            `tasks[${empty}].task is empty or missing: every task needs self-contained instructions in "task" (workers cannot see this conversation). Received keys: ${Object.keys(tasks[empty] ?? {}).join(", ") || "none"}.`,
          );
        }
      }

      let resumedFrom: string | undefined;
      let oldSessionFiles: string[] = [];
      if (p.resumeFrom) {
        const old = loadDelegateStatus(rt.cwd, p.resumeFrom);
        if (!old) throw new Error(`resumeFrom "${p.resumeFrom}" not found under .pi/swarm/delegate/.`);
        if (old.status !== "failed" && old.status !== "cancelled") {
          throw new Error(`Cannot resume run ${p.resumeFrom}: status is "${old.status}" (only failed or cancelled runs can be resumed).`);
        }
        oldSessionFiles = listDelegateRunSessions(rt.cwd, p.resumeFrom);
        if (!oldSessionFiles.length) throw new Error(`Cannot resume run ${p.resumeFrom}: no session file was saved.`);
        if (!tasks.length) {
          const saved = old.request?.tasks ?? [];
          if (!saved.length) throw new Error(`resumeFrom "${p.resumeFrom}" has no saved task list; pass "tasks" explicitly.`);
          tasks = saved.map((t) => ({ ...t }));
        }
        if (p.task?.trim()) {
          const guidance = `\n\nAdditional guidance for this attempt:\n${p.task.trim()}`;
          tasks = tasks.map((t) => ({ ...t, task: `${t.task}${guidance}` }));
        }
        resumedFrom = p.resumeFrom;
      } else if (p.task?.trim()) {
        throw new Error('"task" is additional guidance and is only valid together with "resumeFrom"; put task instructions in tasks[].task.');
      }

      if (!tasks.length) {
        throw new Error(`swarm_delegate requires a non-empty "tasks" array (or resumeFrom with a saved task list). Received keys: ${received}.`);
      }

      const agents = tasks.map((t, i): AgentDef | undefined =>
        rt.inlineAgent(
          rt.resolveAgent(t.agent, { inlineRole: !!t.role?.trim(), allowBuiltin: true }),
          { role: t.role, tools: t.tools },
          `inline#${i + 1}`,
        ),
      );
      const request: DelegateRunRequest = {
        tasks,
        chain: p.chain,
        timeoutMinutes: p.timeoutMinutes,
        thinkingLevel: p.thinkingLevel,
        cwd: p.cwd,
        showThinking: p.showThinking,
        resumedFrom,
      };
      const run = beginDelegateRun(rt.cwd, request);
      setDelegateRunRunning(run);
      const runId = run.runId;

      const sessionFiles = tasks.map((_, i) =>
        path.join(delegateRunDir(rt.cwd, runId), tasks.length === 1 ? "session.jsonl" : `session-${i + 1}.jsonl`),
      );
      for (const source of oldSessionFiles) {
        const name = path.basename(source);
        const index = name === "session.jsonl" ? 0 : Number(/^session-(\d+)\.jsonl$/.exec(name)?.[1]) - 1;
        const destination = sessionFiles[index];
        if (destination === undefined) continue;
        try {
          fs.copyFileSync(source, destination);
        } catch {
          /* A pruned session does not prevent a different task in this batch from resuming. */
        }
      }

      const depth = Number(process.env.PI_SWARM_DEPTH ?? "0") || 0;
      const interactive = depth === 0 && (ctx.mode === "tui" || ctx.mode === "rpc");
      const useAsync = interactive && p.async !== false;
      const timeoutMin = clampNum(p.timeoutMinutes, useAsync ? rt.config.delegate.asyncTimeoutMin : rt.config.delegate.syncTimeoutMin, 0, 1440);
      const idleMin = clampNum(rt.config.delegate.idleTimeoutMin, 5, 0, 1440);

      let failureReason: DelegateFailureReason | undefined;
      let failureMessage: string | undefined;
      let hardTimer: ReturnType<typeof setTimeout> | undefined;
      let idleTimer: ReturnType<typeof setInterval> | undefined;
      const clearTimers = () => {
        if (hardTimer) clearTimeout(hardTimer);
        if (idleTimer) clearInterval(idleTimer);
        hardTimer = undefined;
        idleTimer = undefined;
      };
      const abortWithFailure = (reason: DelegateFailureReason, message: string) => {
        if (run.controller.signal.aborted) return;
        failureReason = reason;
        failureMessage = message;
        run.reason = reason;
        run.error = message;
        run.controller.abort(reason);
      };
      if (timeoutMin > 0) {
        hardTimer = setTimeout(() => abortWithFailure("timeout", `timeout after ${timeoutMin} min`), timeoutMin * 60_000);
        hardTimer.unref?.();
      }
      if (idleMin > 0) {
        const tick = Math.max(20, Math.min(500, (idleMin * 60_000) / 4));
        idleTimer = setInterval(() => {
          if (run.controller.signal.aborted) return;
          if (Date.now() - run.lastActivityAt >= idleMin * 60_000) abortWithFailure("idle-timeout", `idle-timeout: no activity for ${idleMin} min`);
        }, tick);
        idleTimer.unref?.();
      }

      let toolSignalAbort: (() => void) | undefined;
      if (!useAsync && signal) {
        toolSignalAbort = () => {
          if (!run.controller.signal.aborted) run.controller.abort("cancelled");
        };
        if (signal.aborted) toolSignalAbort();
        else signal.addEventListener("abort", toolSignalAbort, { once: true });
      }

      const results: (DelegateTaskResult | undefined)[] = new Array(tasks.length).fill(undefined);
      let total = emptyUsage();
      const progress = () =>
        onUpdate?.({
          content: [{ type: "text", text: `${results.filter(Boolean).length}/${tasks.length} finished · ${formatUsd(total.cost)}` }],
          details: {},
        });

      const runOne = async (i: number, taskText: string): Promise<DelegateTaskResult> => {
        const t = tasks[i]!;
        const label = `${t.agent ?? "worker"}#${i + 1}`;
        const agent = agents[i];
        let cwd = baseCwd;
        let wt: { root: string; path: string; branch: string } | undefined;
        if (t.worktree) {
          const root = await repoRoot(baseCwd);
          if (!root) return { label, status: "failed", error: "worktree=true requires the working directory to be inside a git repository." };
          try {
            const created = await createWorktree(root, `dg-${runId}-${i + 1}`, `swarm/delegate/${runId}-${i + 1}`);
            wt = { root, path: created.path, branch: created.branch };
            cwd = created.path;
          } catch (e) {
            return { label, status: "failed", error: (e as Error).message };
          }
        }
        recordDelegateActivity(run, { type: "event", label, event: "task_start" });
        let keep: string | undefined;
        try {
          const res: WorkerResult = await rt.run({
            delegate: true,
            label,
            task: taskText,
            agent,
            model: t.model,
            cwd,
            signal: run.controller.signal,
            thinking: p.thinkingLevel,
            sessionFile: sessionFiles[i],
            onEvent: (ev) => {
              touchDelegateRun(run);
              recordDelegateActivity(run, summarizeEvent(label, ev, p.showThinking === true));
            },
            onStderr: (chunk) => {
              touchDelegateRun(run);
              recordDelegateActivity(run, { type: "event", label, event: "stderr", text: truncate(chunk, 300) });
            },
          });
          total = addUsage(total, res.usage);
          if (wt && res.status === "ok") keep = (await commitAll(wt.path, `swarm(delegate): ${label}`)) ? wt.branch : undefined;
          const status: DelegateTaskResult["status"] = res.status === "ok" ? "ok" : res.status === "aborted" ? "aborted" : "failed";
          return { label, status, branch: keep, output: truncate(res.output, 6000), error: res.error, usage: res.usage };
        } catch (e) {
          return { label, status: "failed", error: (e as Error).message };
        } finally {
          if (wt) {
            await removeWorktree(wt.root, wt.path);
            if (!keep) await safeDeleteBranch(wt.root, wt.branch, (await headSha(wt.root)) ?? "HEAD");
          }
        }
      };

      const buildText = (): string => {
        const blocks = results.map((it, i) => {
          const label = `${tasks[i]!.agent ?? "worker"}#${i + 1}`;
          if (!it) return `## ${label}: not run (aborted or earlier step failed)`;
          const head = `## ${label}: ${it.status}${it.branch ? `  [branch ${it.branch}]` : ""}`;
          const body = [it.status === "ok" ? undefined : `error: ${it.error ?? "unknown"}`, it.output].filter(Boolean).join("\n\n");
          return `${head}\n${body}`;
        });
        const branches = results.some((r) => r?.branch);
        return `${blocks.join("\n\n")}\n\n— ${formatUsd(total.cost)} · ↑${formatTokens(total.input)} ↓${formatTokens(total.output)}${
          failureMessage ? `\nNote: ${failureMessage}` : ""
        }${branches ? "\nBranches are NOT merged. Review them, then merge manually (git merge <branch>)." : ""}`;
      };

      const executeRun = async (): Promise<DelegateRunSummary> => {
        try {
          if (p.chain) {
            let previous = "";
            for (let i = 0; i < tasks.length; i++) {
              const prompt = renderTemplate(tasks[i]!.task, { previous });
              const item = await runOne(i, prompt);
              results[i] = item;
              progress();
              if (item.status !== "ok") break;
              previous = truncate(item.output ?? "", 20_000);
            }
          } else {
            await runPool(
              tasks,
              rt.config.maxConcurrency,
              async (t, i) => {
                results[i] = await runOne(i, t.task);
                progress();
              },
              run.controller.signal,
            );
          }
        } catch (e) {
          if (!failureMessage) failureMessage = (e as Error).message;
        }
        const finished = results.filter((r): r is DelegateTaskResult => !!r);
        const aborted = run.controller.signal.aborted;
        const allOk = finished.length === tasks.length && finished.every((r) => r.status === "ok");
        const status: DelegateRunStatus = allOk ? "ok" : aborted ? (failureReason ? "failed" : "cancelled") : "failed";
        const error = failureMessage ?? finished.find((r) => r.status !== "ok")?.error;
        return finishDelegateRun(run, {
          status,
          reason: failureReason,
          error,
          results: results.map((r, i) => r ?? { label: `${tasks[i]!.agent ?? "worker"}#${i + 1}`, status: "skipped" as const }),
          text: buildText(),
          cost: total.cost,
          tokens: { input: total.input, output: total.output },
        });
      };

      if (useAsync) {
        const bg = (async () => {
          try {
            await executeRun();
          } catch (e) {
            const msg = (e as Error).message;
            finishDelegateRun(run, {
              status: run.controller.signal.aborted ? (failureReason ? "failed" : "cancelled") : "failed",
              reason: failureReason,
              error: msg,
              results: run.results,
              text: `Delegate run failed: ${msg}`,
              cost: total.cost,
              tokens: { input: total.input, output: total.output },
            });
          } finally {
            clearTimers();
            if (run.summary) {
              try {
                rt.onDelegateDone(run.summary);
              } catch {
                /* notification failures must never break the run */
              }
            }
          }
        })();
        void bg;
        return {
          content: [
            {
              type: "text",
              text: `Started delegate run ${runId} in background (${tasks.length} task(s)).\n${artifactLine(run.artifacts)}\nUse swarm_delegate_wait({ runId: "${runId}" }) to wait for it, or swarm_delegate_cancel({ runId }) to stop it.`,
            },
          ],
          details: { runId, status: "running", async: true, results: [], artifacts: run.artifacts },
        };
      }

      try {
        const summary = await executeRun();
        return {
          content: [{ type: "text", text: formatDelegateSummary(summary) }],
          details: { runId: summary.runId, status: summary.status, results: summary.results, artifacts: summary.artifacts },
        };
      } finally {
        clearTimers();
        if (toolSignalAbort && signal) signal.removeEventListener("abort", toolSignalAbort);
      }
    },
  };
}

export function delegateWaitTool(getRt: (cwd: string) => Runtime): ToolDefinition<typeof WaitParams, Record<string, unknown>> {
  return {
    name: "swarm_delegate_wait",
    label: "Swarm: wait for delegate",
    description:
      "Wait for a background swarm_delegate run to finish, then return its result. Default timeout 10s, max 300s. If the run settled and its notification was already delivered, returns a dedupe notice with the artifact paths; if the run is from an earlier session, returns the saved out.md.",
    promptSnippet: 'swarm_delegate_wait({ runId: "del-...", timeoutSec: 60 })',
    parameters: WaitParams,
    prepareArguments: prepareWaitArgs as never,
    renderCall: renderCallFor<WaitParams>("swarm_delegate_wait", (a) => `${a.runId ?? "?"}`),
    renderResult: renderResultText,
    async execute(_id, params: WaitParams, _signal, _onUpdate, ctx) {
      const p = params as WaitParams;
      const runId = typeof p.runId === "string" ? p.runId.trim() : "";
      if (!runId) throw new Error(`swarm_delegate_wait requires "runId". Received keys: ${receivedKeys(p)}.`);
      const rt = getRt(ctx.cwd);
      const timeoutSec = clampNum(p.timeoutSec, 10, 1, 300);

      const run = getDelegateRun(runId);
      if (!run) {
        const sf = loadDelegateStatus(rt.cwd, runId);
        if (!sf) throw new Error(`Unknown delegate run "${runId}": not in this session and no .pi/swarm/delegate/${runId}/status.json was found.`);
        if (sf.status === "queued" || sf.status === "running") {
          return {
            content: [{ type: "text", text: `Run ${runId} is ${sf.status} in another session; this session cannot wait on it.\n${artifactLine(sf.artifacts)}` }],
            details: { runId, status: sf.status, crossSession: true, artifacts: sf.artifacts },
          };
        }
        let outText = "";
        try {
          outText = fs.readFileSync(sf.artifacts.out, "utf-8");
        } catch {
          outText = `Run ${runId} settled with status ${sf.status} (out.md missing; see status.json).`;
        }
        return {
          content: [{ type: "text", text: `${outText}\n\n${artifactLine(sf.artifacts)}` }],
          details: { runId, status: sf.status, results: sf.results, crossSession: true, artifacts: sf.artifacts },
        };
      }

      if (!run.summary) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<"timeout">((res) => {
          timer = setTimeout(() => res("timeout"), timeoutSec * 1000);
        });
        const winner = await Promise.race([run.settled.then(() => "settled" as const), timeout]);
        if (timer) clearTimeout(timer);
        if (winner === "timeout" && !run.summary) {
          return {
            content: [{ type: "text", text: `Run ${runId} still ${run.status} after ${timeoutSec}s.\n${artifactLine(run.artifacts)}` }],
            details: { runId, status: run.status, timedOut: true, artifacts: run.artifacts },
          };
        }
      }
      const summary = run.summary;
      if (!summary) throw new Error(`Run ${runId} ended without a summary (unexpected).`);
      if (run.notified) {
        return {
          content: [
            {
              type: "text",
              text: `Run ${runId} already settled (${summary.status}); its result was already delivered to you (dedupe notice). Read ${summary.artifacts.out} if you need the full output.\n${artifactLine(summary.artifacts)}`,
            },
          ],
          details: { runId, status: summary.status, alreadyNotified: true, artifacts: summary.artifacts },
        };
      }
      run.consumed = true;
      return {
        content: [{ type: "text", text: formatDelegateSummary(summary) }],
        details: { runId, status: summary.status, results: summary.results, artifacts: summary.artifacts },
      };
    },
  };
}

export function delegateCancelTool(getRt: (cwd: string) => Runtime): ToolDefinition<typeof CancelParams, Record<string, unknown>> {
  return {
    name: "swarm_delegate_cancel",
    label: "Swarm: cancel delegate",
    description:
      "Cancel a background swarm_delegate run started in this session (aborts its workers). Artifacts and session files are kept so the run can be resumed with swarm_delegate({ resumeFrom }).",
    promptSnippet: 'swarm_delegate_cancel({ runId: "del-..." })',
    parameters: CancelParams,
    prepareArguments: prepareCancelArgs as never,
    renderCall: renderCallFor<CancelParams>("swarm_delegate_cancel", (a) => `${a.runId ?? "?"}`),
    renderResult: renderResultText,
    async execute(_id, params: CancelParams, _signal, _onUpdate, ctx) {
      const p = params as CancelParams;
      const runId = typeof p.runId === "string" ? p.runId.trim() : "";
      if (!runId) throw new Error(`swarm_delegate_cancel requires "runId". Received keys: ${receivedKeys(p)}.`);
      const rt = getRt(ctx.cwd);
      const run = getDelegateRun(runId);
      if (!run) {
        const sf = loadDelegateStatus(rt.cwd, runId);
        if (sf && (sf.status === "ok" || sf.status === "failed" || sf.status === "cancelled")) {
          return {
            content: [{ type: "text", text: `Run ${runId} already settled with status ${sf.status}; nothing to cancel.\n${artifactLine(sf.artifacts)}` }],
            details: { runId, status: sf.status, already: true, artifacts: sf.artifacts },
          };
        }
        throw new Error(`Unknown delegate run "${runId}": only runs started in this session can be cancelled.`);
      }
      if (run.summary) {
        return {
          content: [{ type: "text", text: `Run ${runId} already settled (${run.summary.status}); nothing to cancel.\n${artifactLine(run.summary.artifacts)}` }],
          details: { runId, status: run.summary.status, already: true, artifacts: run.summary.artifacts },
        };
      }
      cancelDelegateRun(runId);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<"timeout">((res) => {
        timer = setTimeout(() => res("timeout"), 5000);
      });
      await Promise.race([run.settled.then(() => "settled" as const), timeout]);
      if (timer) clearTimeout(timer);
      return {
        content: [
          {
            type: "text",
            text: `Cancelled run ${runId} (status: ${run.status}).\n${artifactLine(run.artifacts)}\nResume with swarm_delegate({ resumeFrom: "${runId}" }).`,
          },
        ],
        details: { runId, status: run.status, artifacts: run.artifacts },
      };
    },
  };
}
