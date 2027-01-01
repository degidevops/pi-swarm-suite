import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Runtime, type Job } from "./runtime.ts";
import { loadConfig } from "./core/config.ts";
import { discoverAgents } from "./core/agents.ts";
import { agentTool } from "./modes/agent.ts";
import { DEPTH_ENV, DELEGATE_MAX_DEPTH_ENV, MATE_ENV, TEAM_DIR_ENV } from "./core/child.ts";
import { formatLog, readLog } from "./core/eventlog.ts";
import { registerChildTools } from "./child-tools.ts";
import { CTL_ENV } from "./core/tmux-control.ts";
import { installTmuxChild } from "./core/tmux-child.ts";
import { delegateCancelTool, delegateTool, delegateWaitTool } from "./modes/delegate.ts";
import {
  cancelDelegateRun,
  delegateArtifactsLine,
  delegateOutReadAt,
  formatFleet,
  getDelegateRun,
  listDelegateRuns,
  loadDelegateStatus,
  markDelegateNotified,
  markDelegateRead,
  type DelegateRunSummary,
} from "./core/delegate-runs.ts";
import { listTeams, mergeTeam, teamLog, teamStatus, teamTool } from "./modes/team.ts";
import { workflowTool } from "./modes/workflow.ts";
import { assertSafeName, formatTokens, formatUsd, truncate } from "./core/util.ts";
import { DashboardComponent } from "./ui-dashboard.ts";
import { buildSwarmSection, detectCompetitorTools, SWARM_TOOL_NAMES } from "./core/prompt.ts";
import { ToolLoopGuard, withLoopGuard } from "./core/loopguard.ts";
import { doctorReport } from "./core/doctor.ts";

const WIDGET_KEY = "swarm-suite";
const CHILD_FLAG = Symbol.for("pi-swarm-suite.child-tools");
const CTL_FLAG = Symbol.for("pi-swarm-suite.tmux-child");
const SECTION_KEY = "swarm_orchestration";
const NEST_FLAG = Symbol.for("pi-swarm-suite.child-delegate");

const HELP = [
  "/swarm status               running workers (phase, idle time, health), jobs, cost",
  "/swarm monitor              watchdog settings + health of every running worker",
  "/swarm open [label]         inspect one worker: state, what it is doing, log tail, how to follow it",
  "/swarm say <label> <text>   talk to a running worker (same as steer; RPC/team workers)",
  "/swarm kill <label>         stop one stuck worker (reported as failed, so team tasks retry)",
  "/swarm tmux [on|off|kill]   every agent runs as a REAL pi in its own tmux window (tmux attach -t swarm-<project>); layout \"tiled\" shows all in one window",
  "/swarm jobs                 background jobs (team/workflow runs)",
  "/swarm fleet [show|cancel]  background delegate runs (swarm_delegate): list, show artifacts, cancel",
  "/swarm cost | reset-cost    token/cost totals | clear the ledger",
  "/swarm doctor               environment diagnosis (tools, agents, config, conflicts)",
  "/swarm agents               discovered agents (tier, tools)",
  "/swarm teams                teams in this project",
  "/swarm tasks <team>         shared task list incl. plans awaiting approval",
  "/swarm log <team> [n]       event log (starts, failures, steers, merges)",
  "/swarm steer <label> <text> send a live instruction to a running teammate (works cross-process)",
  "/swarm merge <team>         merge completed task branches (human gate)",
  "/swarm board                interactive dashboard TUI (workers, jobs, cost)",
  "/swarm tail <team> [taskId] tail a worker's session output (ROADMAP #3)",
  "/swarm attach [team]        list running teams or show a team's workers/jobs (ROADMAP #7)",
  "/swarm stop [job-id]        abort everything, or one background job",
].join("\n");

function ownPath(): string | undefined {
  try {
    return path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return undefined;
  }
}

async function steerPrompt(rt: Runtime, ctx: ExtensionContext, dash: DashboardComponent): Promise<void> {
  const labels = rt.steerableLabels();
  if (!labels.length) {
    dash.setStatus("No steerable workers running", "warning");
    return;
  }
  const label = await ctx.ui.select("Steer which worker?", labels);
  if (!label) return;
  const text = await ctx.ui.input(`Instruction for ${label}`);
  if (!text) return;
  const ok = rt.steer(label, text);
  dash.setStatus(ok ? `Steered ${label}` : `Worker ${label} not running`, ok ? "info" : "warning");
}

async function abortPrompt(rt: Runtime, ctx: ExtensionContext, dash: DashboardComponent): Promise<void> {
  const jobs = rt.runningJobs();
  if (!jobs.length) {
    dash.setStatus("No background jobs to abort", "warning");
    return;
  }
  const pick = await ctx.ui.select("Abort which job?", jobs.map((j) => `${j.id} (${j.name})`));
  if (!pick) return;
  const id = pick.split(" ")[0];
  const ok = rt.stopJob(id);
  dash.setStatus(ok ? `Stopping job ${id}` : `Job ${id} not running`, ok ? "info" : "warning");
}

export default function swarmSuite(pi: ExtensionAPI): void {
  const depth = Number(process.env[DEPTH_ENV] ?? "0") || 0;

  if (depth >= 1) {
    // Worker running as a real interactive pi inside a tmux window: forward events / obey the lead.
    const ctlDir = process.env[CTL_ENV];
    const gc = globalThis as Record<symbol, unknown>;
    if (ctlDir && !gc[CTL_FLAG]) {
      gc[CTL_FLAG] = true;
      installTmuxChild(pi, ctlDir);
    }
    const teamDirEnv = process.env[TEAM_DIR_ENV];
    const mate = process.env[MATE_ENV];
    const g = globalThis as Record<symbol, unknown>;
    if (teamDirEnv && mate && !g[CHILD_FLAG]) {
      g[CHILD_FLAG] = true; // -e and an installed copy may both load this file in the child
      registerChildTools(pi, teamDirEnv, mate);
    }
    // Delegate-only nesting: a delegate child may call swarm_delegate again until PI_SWARM_DELEGATE_MAX_DEPTH
    // (default 2). Children never get swarm_team / swarm_workflow / swarm_agent.
    const maxDepth = Number(process.env[DELEGATE_MAX_DEPTH_ENV] ?? "2");
    if (Number.isInteger(maxDepth) && maxDepth <= 8 && depth < maxDepth && !g[NEST_FLAG]) {
      g[NEST_FLAG] = true;
      let childRt: Runtime | undefined;
      let childCtx: ExtensionContext | undefined;
      const getChildRt = (cwd: string): Runtime => {
        if (!childRt || childRt.cwd !== cwd) {
          const c = childCtx;
          if (!c) throw new Error("swarm: session not initialised yet");
          const trusted = c.isProjectTrusted();
          const { config, warnings } = loadConfig(c.cwd, trusted);
          config.delegate.maxDepth = maxDepth;
          const runtime = new Runtime(c.cwd, config, trusted, depth);
          runtime.childToolLimit = () => pi.getActiveTools();
          runtime.agents = discoverAgents(c.cwd, trusted);
          runtime.reloadAgents = () => discoverAgents(c.cwd, trusted);
          runtime.extPath = ownPath();
          if (c.model) runtime.sessionModel = `${c.model.provider}/${c.model.id}`;
          if (warnings.length) c.ui.notify(`swarm: ${warnings.join("; ")}`, "warning");
          childRt = runtime;
        }
        return childRt;
      };
      const childGuard = new ToolLoopGuard();
      pi.on("session_start", async (_event, ctx) => {
        childCtx = ctx;
      });
      pi.on("before_agent_start", async (event, ctx) => {
        const tools = event.systemPromptOptions.selectedTools ?? [];
        const customOnly = childRt?.config.customRolesOnly ?? true;
        if (tools.some((t) => SWARM_TOOL_NAMES.has(t))) event.systemPromptOptions.sections[SECTION_KEY] = buildSwarmSection(detectCompetitorTools(tools), customOnly);
        else delete event.systemPromptOptions.sections[SECTION_KEY];
      });
      pi.on("session_shutdown", async () => {
        childRt?.abortAll("session shutdown");
      });
      pi.registerTool(withLoopGuard(delegateTool(getChildRt), childGuard));
      pi.registerTool(withLoopGuard(delegateWaitTool(getChildRt), childGuard));
      pi.registerTool(withLoopGuard(delegateCancelTool(getChildRt), childGuard));
    }
    return;
  }

  let rt: Runtime | undefined;
  let uiCtx: ExtensionContext | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Active tools from the last before_agent_start snapshot (empty before the first turn). */
  let activeTools: string[] = [];
  /** Foreign delegation tools detected in the last prompt (for the prompt section and /swarm doctor). */
  let competitorTools: string[] = [];
  /** Delegate notifications that failed to send (retried on the next before_agent_start / agent_end). */
  let pendingDelegateNotices: { runId: string; status: string; content: string; details: Record<string, unknown> }[] = [];
  let shortcutRegistered = false;

  const refreshWidget = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      try {
        const lines = rt?.widgetLines() ?? [];
        uiCtx?.ui.setWidget(WIDGET_KEY, lines.length ? lines : undefined);
      } catch {
        /* context may be invalidated during session replacement */
      }
    }, 150);
  };

  /** Wake the lead when a background job settles, with the result as context. */
  const notifyJob = (job: Job) => {
    const head = `Background ${job.kind} job ${job.id} (${job.name}) ${job.status}.`;
    const body = job.result ? `\n\n${truncate(job.result, 12_000)}` : "";
    try {
      pi.sendMessage({ customType: "swarm-job", content: `${head}${body}`, display: true, details: { id: job.id, status: job.status } }, { triggerTurn: true, deliverAs: "followUp" });
    } catch {
      uiCtx?.ui.notify(head, "info");
    }
  };

  /**
   * Worker health alerts. The user always sees them; the lead agent is also told when a worker was stopped
   * as stalled (so it can re-plan or steer) — "quiet" is only a warning and stays out of the model's context.
   */
  const notifyAlert = (a: { kind: "quiet" | "stalled" | "recovered" | "message" | "supervision"; label: string; text: string; urgent?: boolean; wake?: boolean }) => {
    try {
      uiCtx?.ui.notify(`swarm: ${a.text}`, a.kind === "recovered" || a.kind === "message" || a.kind === "supervision" ? "info" : "warning");
    } catch {
      /* ui may be gone */
    }
    if (a.kind === "message") {
      // Teammates talking to the lead: a blocker/question wakes the lead up, FYIs just queue.
      try {
        pi.sendMessage({ customType: "swarm-message", content: `[swarm team] ${a.text}`, display: true, details: { label: a.label } }, { triggerTurn: a.urgent === true || a.wake === true, deliverAs: "followUp" });
      } catch {
        /* best-effort */
      }
      return;
    }
    if (a.kind === "supervision") {
      // Team checkpoint / anomaly (task done, plan ready, gate fail, scope violation, stuck): wake the
      // lead so it can inspect the worker directly and intervene (supervision design — SPEC.md Step 2).
      // Wakes unless explicitly suppressed; upstream coalescing keeps a busy team from storming the lead.
      try {
        pi.sendMessage({ customType: "swarm-supervision", content: `[swarm supervision] ${a.text}`, display: true, details: { label: a.label, kind: a.kind } }, { triggerTurn: a.wake !== false, deliverAs: "followUp" });
      } catch {
        /* best-effort */
      }
      return;
    }
    if (a.kind !== "stalled") return;
    try {
      pi.sendMessage({ customType: "swarm-alert", content: `[swarm monitor] ${a.text}`, display: true, details: { label: a.label, kind: a.kind } }, { triggerTurn: a.wake === true, deliverAs: "followUp" });
    } catch {
      /* best-effort */
    }
  };

  /** Background delegate run settled: wake the lead with the result (or queue it for recovery). */
  const notifyDelegateDone = (summary: DelegateRunSummary) => {
    const run = getDelegateRun(summary.runId);
    const notifyIfRead = rt?.config.delegate.notifyIfRead ?? "skip";
    if (notifyIfRead === "skip") {
      if (run?.consumed) return;
      const readAt = run?.readAt ?? delegateOutReadAt(summary.artifacts.out);
      if (readAt !== undefined && summary.endedAt !== undefined && readAt >= summary.endedAt) return;
    }
    const head = `Background delegate run ${summary.runId} ${summary.status}${summary.reason ? ` (${summary.reason})` : ""}.`;
    const body = summary.text ? `\n\n${truncate(summary.text, 12_000)}` : "";
    const content = `${head}${body}\n\n${delegateArtifactsLine(summary.artifacts)}`;
    const details = { runId: summary.runId, status: summary.status, results: summary.results, artifacts: summary.artifacts };
    try {
      pi.sendMessage({ customType: "swarm:delegate-notification", content, display: true, details }, { triggerTurn: true, deliverAs: "followUp" });
      markDelegateNotified(summary.runId);
    } catch (e) {
      pendingDelegateNotices.push({ runId: summary.runId, status: summary.status, content, details });
      try {
        uiCtx?.ui.notify(`swarm: delegate result for ${summary.runId} queued (delivery failed: ${e instanceof Error ? e.message : String(e)}); retrying on the next turn`, "warning");
      } catch {
        /* ui may be gone */
      }
    }
  };

  /** Flush queued delegate results with a Recovery notice. */
  const flushDelegateNotices = () => {
    if (!pendingDelegateNotices.length) return;
    const batch = [...pendingDelegateNotices];
    const content = `Recovery notice: ${batch.length} earlier delegate result(s) were queued because delivery failed.\n\n${batch.map((n) => n.content).join("\n\n---\n\n")}`;
    try {
      pi.sendMessage(
        { customType: "swarm:delegate-recovery", content, display: true, details: { runIds: batch.map((n) => n.runId) } },
        { triggerTurn: true, deliverAs: "followUp" },
      );
      for (const n of batch) markDelegateNotified(n.runId);
      pendingDelegateNotices = pendingDelegateNotices.filter((n) => !batch.includes(n));
    } catch {
      /* keep the queue for the next attempt */
    }
  };

  const build = (ctx: ExtensionContext): Runtime => {
    const trusted = ctx.isProjectTrusted();
    const { config, warnings } = loadConfig(ctx.cwd, trusted);
    const runtime = new Runtime(ctx.cwd, config, trusted, depth);
    runtime.agents = discoverAgents(ctx.cwd, trusted);
    runtime.reloadAgents = () => discoverAgents(ctx.cwd, trusted);
    runtime.extPath = ownPath();
    runtime.childToolLimit = () => (typeof pi.getActiveTools === "function" ? pi.getActiveTools() : activeTools);
    if (ctx.model) runtime.sessionModel = `${ctx.model.provider}/${ctx.model.id}`;
    runtime.onChange = refreshWidget;
    runtime.onJobDone = notifyJob;
    runtime.onAlert = notifyAlert;
    runtime.onDelegateDone = notifyDelegateDone;
    if (warnings.length) ctx.ui.notify(`swarm: ${warnings.join("; ")}`, "warning");
    return runtime;
  };

  const getRt = (cwd: string): Runtime => {
    if (!rt || rt.cwd !== cwd) {
      if (!uiCtx) throw new Error("swarm: session not initialised yet");
      rt = build(uiCtx);
    }
    return rt;
  };

  pi.on("session_start", async (_event, ctx) => {
    uiCtx = ctx;
    rt = build(ctx);
    const key = rt.config.delegate.fleetShortcut?.trim();
    if (key && !shortcutRegistered && typeof (pi as { registerShortcut?: unknown }).registerShortcut === "function") {
      try {
        pi.registerShortcut(key as never, {
          description: "swarm: delegate fleet",
          handler: async (c) => {
            try {
              c.ui.notify(formatFleet(listDelegateRuns(c.cwd)), "info");
            } catch {
              /* best-effort */
            }
          },
        });
        shortcutRegistered = true;
      } catch (e) {
        try {
          ctx.ui.notify(`swarm: fleetShortcut "${key}" could not be registered: ${e instanceof Error ? e.message : String(e)}`, "warning");
        } catch {
          /* ignore */
        }
      }
    }
  });

  // Teach the model the three modes, the built-in roles and — when other delegation tools
  // (e.g. billion-context's acp_delegate) are active — to prefer the swarm tools. Tool
  // descriptions alone lose against a competitor that injects a dedicated prompt section.
  pi.on("before_agent_start", async (event, ctx) => {
    flushDelegateNotices();
    // Workers should follow the lead's model even after a mid-session model switch.
    if (rt && ctx?.model) rt.sessionModel = `${ctx.model.provider}/${ctx.model.id}`;
    const tools = event.systemPromptOptions.selectedTools ?? [];
    const customOnly = rt?.config.customRolesOnly ?? true;
    activeTools = [...tools];
    competitorTools = detectCompetitorTools(tools);
    leadGuard.ok(); // a new user turn starts fresh; only consecutive failures within a run trip the breaker
    if (tools.some((t) => SWARM_TOOL_NAMES.has(t))) {
      event.systemPromptOptions.sections[SECTION_KEY] = buildSwarmSection(competitorTools, customOnly);
    } else {
      // Safety net: never leave a stale swarm section in the prompt when our tools are disabled.
      delete event.systemPromptOptions.sections[SECTION_KEY];
    }
  });

  pi.on("agent_end", async () => {
    flushDelegateNotices();
  });

  // Track when the lead reads a delegate run's out.md directly: a run already read after it ended
  // suppresses the duplicate notification (delegate.notifyIfRead = "skip", the default).
  pi.on("tool_result", (event: unknown) => {
    const e = event as { toolName?: string; input?: { path?: unknown } };
    if (e?.toolName !== "read" || typeof e.input?.path !== "string") return;
    const p = e.input.path;
    const abs = path.isAbsolute(p) ? p : path.resolve(uiCtx?.cwd ?? rt?.cwd ?? process.cwd(), p);
    markDelegateRead(abs);
  });

  pi.on("session_shutdown", async () => {
    rt?.abortAll("session shutdown");
    if (timer) clearTimeout(timer);
    try {
      uiCtx?.ui.setWidget(WIDGET_KEY, undefined);
    } catch {
      /* ignore */
    }
  });

  // H-2: one shared circuit breaker for the lead-side tools — N consecutive identical
  // failures abort the run instead of letting a weak model retry forever (AUDIT-0.8-realmodel).
  const leadGuard = new ToolLoopGuard();
  pi.registerTool(withLoopGuard(agentTool(getRt), leadGuard));
  pi.registerTool(withLoopGuard(delegateTool(getRt), leadGuard));
  pi.registerTool(withLoopGuard(delegateWaitTool(getRt), leadGuard));
  pi.registerTool(withLoopGuard(delegateCancelTool(getRt), leadGuard));
  pi.registerTool(withLoopGuard(teamTool(getRt), leadGuard));
  pi.registerTool(withLoopGuard(workflowTool(getRt), leadGuard));

  pi.registerCommand("swarm", {
    description: "Swarm suite: status | jobs | fleet | cost | doctor | agents | teams | tasks | log | steer | merge | stop",
    getArgumentCompletions: (prefix) => {
      const subs = ["status", "monitor", "open", "say", "kill", "tmux", "jobs", "fleet", "cost", "reset-cost", "doctor", "agents", "teams", "tasks", "log", "steer", "merge", "board", "tail", "attach", "stop", "help"];
      const hits = subs.filter((s) => s.startsWith(prefix.trim()));
      return hits.length ? hits.map((s) => ({ value: s, label: s })) : null;
    },
    handler: async (args, ctx) => {
      uiCtx = ctx;
      const [sub = "help", ...rest] = args.trim().split(/\s+/);
      const runtime = getRt(ctx.cwd);
      const say = (m: string, level: "info" | "warning" | "error" = "info") => ctx.ui.notify(m, level);
      try {
        switch (sub) {
          case "status": {
            // Full view: includes recently finished workers (the live widget hides them).
            const lines = runtime.statusLines();
            say(lines.length ? lines.join("\n") : "swarm: idle");
            break;
          }
          case "monitor": {
            say(runtime.monitorLines().join("\n"));
            break;
          }
          case "open": {
            if (!rest[0]) {
              const all = [...runtime.workers.values()].reverse();
              say(
                all.length
                  ? `Workers (newest first) — /swarm open <label>:\n${all.map((w) => `${w.status === "running" ? "●" : "○"} ${w.label}${w.logPath ? `\n    ${w.logPath}` : ""}`).join("\n")}`
                  : "No workers yet in this session.",
              );
              break;
            }
            const card = runtime.inspect(rest[0]);
            say(card ?? `no worker matching "${rest[0]}". Try /swarm open to list them.`, card ? "info" : "warning");
            break;
          }
          case "say": {
            const [label, ...words] = rest;
            if (!label || !words.length) throw new Error(`usage: /swarm say <label> <text>. Live: ${runtime.steerableLabels().join(", ") || "(none)"}`);
            const w = runtime.findWorker(label);
            const text = words.join(" ");
            if (w && w.status === "running" && runtime.steer(w.label, text)) say(`sent to ${w.label}`, "info");
            else if (w && w.status === "running" && !w.steerable) say(`${w.label} is a one-shot worker and cannot be steered; use /swarm kill ${w.label} if it is stuck.`, "warning");
            else if (runtime.steer(label, text)) say(`sent to ${label}`, "info");
            else {
              const team = label.split("/")[0];
              if (team && runtime.steerCrossProcess(team, label, text)) say(`queued for ${label} (picked up by the session that runs it)`, "info");
              else say(`no running steerable worker "${label}"`, "warning");
            }
            break;
          }
          case "kill": {
            if (!rest[0]) throw new Error("usage: /swarm kill <label>");
            say(runtime.killWorker(rest[0]) ? `stopping ${rest[0]} (reported as failed)` : `no running worker "${rest[0]}"`, "info");
            break;
          }
          case "tmux": {
            const arg = rest[0] ?? "status";
            if (arg === "on" || arg === "off") {
              const r = runtime.setTmux(arg === "on");
              say(r.message, r.ok ? "info" : "warning");
            } else if (arg === "kill") {
              say(runtime.tmux.killSession() ? "tmux session removed." : "no tmux session to remove.", "info");
            } else {
              const t = runtime.tmux;
              const wins = t.listWindows();
              say(
                [
                  `tmux: ${t.available() ? "found" : "NOT found on PATH"} · integration ${t.enabled ? "on" : "off"} · session ${t.session}${wins.length ? ` (${wins.length} windows: ${wins.join(", ")})` : ""}`,
                  t.enabled ? `watch in another terminal: ${t.attachCommand()}` : "enable with /swarm tmux on, or set { \"tmux\": true } in swarm.json",
                ].join("\n"),
              );
            }
            break;
          }
          case "jobs": {
            const jobs = [...runtime.jobs.values()];
            say(
              jobs.length
                ? jobs.map((j) => `${j.id} [${j.status}] ${j.name} ${Math.round(((j.endedAt ?? Date.now()) - j.startedAt) / 1000)}s`).join("\n")
                : "No background jobs.",
            );
            break;
          }
          case "fleet": {
            const [action, runId] = rest;
            if (!action) {
              say(formatFleet(listDelegateRuns(runtime.cwd)));
              break;
            }
            if (action === "show") {
              if (!runId) throw new Error("usage: /swarm fleet show <runId>");
              const live = getDelegateRun(runId);
              const sf = live ? undefined : loadDelegateStatus(runtime.cwd, runId);
              if (!live && !sf) {
                say(`no delegate run "${runId}"`, "warning");
                break;
              }
              if (live) {
                say(
                  [
                    `${live.runId} [${live.status}]${live.reason ? ` (${live.reason})` : ""}`,
                    `started: ${new Date(live.startedAt).toISOString()}`,
                    live.endedAt ? `ended: ${new Date(live.endedAt).toISOString()}` : "",
                    live.error ? `error: ${live.error}` : "",
                    delegateArtifactsLine(live.artifacts),
                    live.summary ? `\n${truncate(live.summary.text, 4000)}` : "",
                  ]
                    .filter(Boolean)
                    .join("\n"),
                );
              } else if (sf) {
                say(
                  [
                    `${sf.runId} [${sf.status}]${sf.reason ? ` (${sf.reason})` : ""}`,
                    `started: ${new Date(sf.startedAt).toISOString()}`,
                    sf.endedAt ? `ended: ${new Date(sf.endedAt).toISOString()}` : "",
                    sf.error ? `error: ${sf.error}` : "",
                    sf.artifacts ? delegateArtifactsLine(sf.artifacts) : "",
                  ]
                    .filter(Boolean)
                    .join("\n"),
                );
              }
              break;
            }
            if (action === "cancel") {
              if (!runId) throw new Error("usage: /swarm fleet cancel <runId>");
              const r = cancelDelegateRun(runId);
              if (!r) {
                const sf = loadDelegateStatus(runtime.cwd, runId);
                say(
                  sf
                    ? `run ${runId} is ${sf.status}${sf.status === "running" ? " in another session (cancel from that session)" : " (nothing to cancel)"}`
                    : `no delegate run "${runId}"`,
                  "warning",
                );
                break;
              }
              say(r.already ? `run ${runId} already settled (${r.status})` : `cancelling run ${runId} (status: ${r.status})`);
              break;
            }
            say(`unknown fleet action "${action}" — usage: /swarm fleet [show <runId> | cancel <runId>]`, "warning");
            break;
          }
          case "cost": {
            const u = runtime.ledger.snapshot();
            const b = runtime.ledger.budgetUsd !== undefined ? ` of ${formatUsd(runtime.ledger.budgetUsd)}` : " (no budget set)";
            const byAgent = runtime.agentCosts();
            const agentTxt = Object.keys(byAgent).length ? ` · by agent: ${Object.entries(byAgent).map(([a, c]) => `${a}=${formatUsd(c)}`).join("  ")}` : "";
            say(`${formatUsd(u.cost)}${b} · ↑${formatTokens(u.input)} ↓${formatTokens(u.output)} · ${u.turns} turns${agentTxt}`);
            break;
          }
          case "reset-cost":
            runtime.ledger.purge();
            say("swarm: ledger reset (persisted .pi/swarm/ledger.jsonl deleted)");
            break;
          case "doctor":
            say(doctorReport({ runtime, extPath: ownPath(), activeTools, competitorTools }));
            break;
          case "agents": {
            runtime.refreshAgents();
            const list = [...runtime.agents.values()].map(
              (a) => `${a.name} [${a.source}${a.tier ? `, ${a.tier}` : ""}] tools: ${a.tools?.join(",") ?? "(all/default)"} — ${a.description}${a.source === "builtin" ? "" : `\n    ${a.filePath}`}`,
            );
            say(list.length ? list.join("\n") : "No agents found. Add .md files to ~/.pi/agent/agents or .pi/agents (trusted projects only). See docs/CUSTOM-AGENTS.md.");
            break;
          }
          case "teams": {
            const t = listTeams(runtime.cwd);
            say(t.length ? t.join("\n") : "No teams in this project.");
            break;
          }
          case "tasks": {
            if (!rest[0]) throw new Error("usage: /swarm tasks <team>");
            say(teamStatus(runtime.cwd, rest[0]));
            break;
          }
          case "log": {
            if (!rest[0]) throw new Error("usage: /swarm log <team> [n]");
            const n = Number(rest[1]) || 30;
            const out = formatLog(readLog(teamLog(runtime.cwd, rest[0]), n));
            say(out || "(empty log)");
            break;
          }
          case "steer": {
            const [label, ...words] = rest;
            if (!label || !words.length) throw new Error(`usage: /swarm steer <label> <text>. Live: ${runtime.steerableLabels().join(", ") || "(none)"}`);
            const text = words.join(" ");
            if (runtime.steer(label, text)) {
              say(`steered ${label}`, "info");
            } else {
              // Cross-process: label format is teamName/mateName#taskId; try steering via disk.
              const team = label.split("/")[0];
              if (team && runtime.steerCrossProcess(team, label, text)) {
                say(`queued steer for ${label} on team ${team} (will be picked up by the running session)`, "info");
              } else {
                say(`no running steerable worker "${label}"`, "warning");
              }
            }
            break;
          }
          case "board": {
            if (ctx.mode !== "tui") {
              say("swarm board requires interactive TUI mode. Run `pi` without --mode json/rpc/print.", "warning");
              break;
            }
            await ctx.ui.custom((_tui, _theme, _keybindings, done) => {
              const dash = new DashboardComponent(runtime);
              const unlisten = _tui.addInputListener((data) => {
                const key = data.toLowerCase();
                if (key === "q") {
                  done(undefined);
                  return { consume: true };
                }
                if (key === "r") {
                  dash.invalidate();
                  return { consume: true };
                }
                if (key === "s") {
                  void steerPrompt(runtime, ctx, dash);
                  return { consume: true };
                }
                if (key === "a") {
                  void abortPrompt(runtime, ctx, dash);
                  return { consume: true };
                }
                return undefined;
              });
              dash.dispose = () => unlisten();
              return dash;
            }, { overlay: true });
            break;
          }
          case "tail": {
            if (!rest[0]) throw new Error("usage: /swarm tail <team> [taskId]");
            const team = rest[0];
            const taskId = rest[1];
            const base = path.join(runtime.cwd, ".pi", "swarm", "teams", assertSafeName(team, "team name"));
            const out: string[] = [];
            if (taskId) {
              const t = path.join(base, "transcripts", `${taskId}.jsonl`);
              if (fs.existsSync(t)) {
                const lines = fs.readFileSync(t, "utf-8").split("\n").filter(Boolean);
                out.push(`... transcript for task ${taskId} ...`);
                out.push(...lines.slice(-30));
              } else {
                out.push(`No transcript for task ${taskId} in team ${team}.`);
              }
            } else {
              // List recent session/worker output under .pi/swarm/teams/<team>/sessions/<taskId>/
              const sessionsDir = path.join(base, "sessions");
              if (fs.existsSync(sessionsDir)) {
                const taskDirs = fs.readdirSync(sessionsDir, { withFileTypes: true }).filter((e) => e.isDirectory());
                for (const td of taskDirs) {
                  out.push(`=== task ${td.name} ===`);
                  const sessDir = path.join(sessionsDir, td.name);
                  const files = fs.readdirSync(sessDir).filter((f) => f.endsWith(".jsonl") || f.endsWith(".log"));
                  for (const f of files.slice(-5)) {
                    const content = fs.readFileSync(path.join(sessDir, f), "utf-8");
                    out.push(`--- ${f} ---`);
                    out.push(...content.split("\n").filter(Boolean).slice(-10));
                  }
                }
                if (taskDirs.length === 0) out.push(`No sessions found for team ${team}.`);
              } else {
                out.push(`No sessions directory yet. Run the team to create worker sessions.`);
              }
            }
            say(out.join("\n"));
            break;
          }
          case "attach": {
            const team = rest[0];
            if (!team) {
              const teams = runtime.listAttachableTeams();
              if (teams.length === 0) {
                say("No running teams to attach to. Start one with /swarm run <team>.", "info");
              } else {
                say("Running teams (attachable from this session):\n" + teams.map((t) => `  ${t}`).join("\n"), "info");
              }
              break;
            }
            const info = runtime.getTeamRunning(team);
            if (!info) {
              say(`Team ${team} is not running (or has already settled). Use /swarm attach without args to list running teams.`, "warning");
              break;
            }
            const workers = runtime.getTeamWorkers(team);
            const jobs = runtime.getTeamJobs(team);
            const out: string[] = [];
            out.push(`Team ${team} — started ${new Date(info.startedAt).toLocaleTimeString()}`);
            out.push(`  mates: ${info.mates.join(", ")}`);
            out.push("");
            if (workers.length) {
              out.push("Workers:");
              for (const w of workers) {
                const icon = w.status === "running" ? "●" : w.status === "ok" ? "✓" : "✗";
                const steerMark = w.steerable ? " ⇄" : "";
                const last = w.last ? ` · ${w.last}` : "";
                const mon = w.status === "running" && w.health ? ` · ${w.health}${w.phase ? ` (${w.phase})` : ""}${w.lastActivityAt ? ` · last activity ${Math.round((Date.now() - w.lastActivityAt) / 1000)}s ago` : ""}` : "";
                out.push(`  ${icon} ${w.label}${steerMark} ${w.status}${mon}${last}`);
                if (w.logPath) out.push(`      log: tail -F '${w.logPath}'`);
              }
            } else {
              out.push("Workers: (none)");
            }
            out.push("");
            if (jobs.length) {
              out.push("Jobs:");
              for (const j of jobs) {
                const icon = j.status === "running" ? "●" : j.status === "done" ? "✓" : "✗";
                out.push(`  ${icon} ${j.id} ${j.kind}:${j.name} ${j.status}`);
              }
            } else {
              out.push("Jobs: (none)");
            }
            out.push("");
            out.push(`To steer a worker: /swarm steer ${workers.find((w) => w.status === "running")?.label ?? "<label>"} <instruction>`);
            say(out.join("\n"), "info");
            break;
          }
          case "merge": {
            if (!rest[0]) throw new Error("usage: /swarm merge <team>");
            say(await mergeTeam(runtime, rest[0]));
            break;
          }
          case "stop": {
            if (rest[0]) say(runtime.stopJob(rest[0]) ? `stopping ${rest[0]}` : `no running job ${rest[0]}`);
            else {
              runtime.abortAll("user stop");
              say("swarm: aborted all running workers and jobs", "warning");
            }
            break;
          }
          default:
            say(HELP);
        }
      } catch (e) {
        say(`swarm: ${e instanceof Error ? e.message : String(e)}`, "error");
      }
    },
  });
}
