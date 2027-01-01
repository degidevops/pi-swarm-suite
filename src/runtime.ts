import { type AgentDef, type SwarmConfig, type Tier, type Usage, type WorkerResult } from "./types.ts";
import { Ledger } from "./core/ledger.ts";
import { runWorkerProcess, type WorkerOptions } from "./core/worker.ts";
import { RpcWorker } from "./core/rpc.ts";
import { TmuxWorker } from "./core/tmux-worker.ts";
import { setPresence } from "./core/presence.ts";
import type { ResidentWorker } from "./core/worker.ts";
import { BUILT_IN_AGENTS } from "./core/agents.ts";
import { DELEGATE_MAX_DEPTH_ENV, MATE_ENV, TEAM_DIR_ENV } from "./core/child.ts";
import type { DelegateRunSummary } from "./core/delegate-runs.ts";
import {
  writeTeamRunning, removeTeamRunning,
  writeWorkerState, removeWorkerState,
  writeJobState, removeJobState,
  listRunningTeams, readTeamRunning, readTeamWorkers, readTeamJobs,
  pollSteerCommands, writeSteerCommand,
  type WorkerAttachInfo, type JobAttachInfo,
} from "./core/attach.ts";
import { firstLine, formatTokens, formatUsd } from "./core/util.ts";
import * as path from "node:path";
import {
  ActivityTracker, DEFAULT_MONITOR, assess, describePhase, describeProbe, formatDuration,
  type Health, type MonitorConfig, type ProbeResult,
} from "./core/monitor.ts";
import { WorkLog, newRunId, pruneOldRuns, safeFileName, statusFile, tailLog, workersDir } from "./core/worklog.ts";
import { TmuxManager } from "./core/tmux.ts";
import { type ResidentStats, emptyResidentStats, needsRecycle, buildHandover } from "./core/hygiene.ts";
import * as fs from "node:fs";

/** Tools the messaging extension adds inside team children; they must survive a `--tools` allowlist. */
export const CHILD_TOOL_NAMES = ["team_message", "team_ask", "team_inbox", "team_tasks", "team_task_request", "team_directory", "team_decide", "team_decisions"];
/** Delegate-only nesting: tools a child may call while child depth < delegate.maxDepth (never team/workflow/agent). */
export const DELEGATE_TOOL_NAMES = ["swarm_delegate", "swarm_delegate_wait", "swarm_delegate_cancel"];
const READ_ONLY = new Set(["read", "grep", "find", "ls"]);

/** Read-only agents are routed to the cheap model tier automatically. */
export function pickTier(tools: string[] | undefined): Tier {
  return tools?.length && tools.every((t) => READ_ONLY.has(t)) ? "cheap" : "worker";
}

export interface WorkerInfo {
  id: number;
  label: string;
  status: "running" | "ok" | "failed" | "aborted";
  startedAt: number;
  endedAt?: number;
  last: string;
  steerable: boolean;
  /** Session directory for workers that persist across sessions (ROADMAP #3). */
  sessionDir?: string;
  /** Team name this worker belongs to (for cross-process attach, ROADMAP #7). */
  team?: string;
  /** Working directory of the worker (its git worktree for team tasks). */
  cwd?: string;
  /** Live activity state machine fed by the child's event stream. */
  tracker: ActivityTracker;
  /** Monitor verdict: active, quiet (silent longer than idleWarnSec) or stalled (about to be / was killed). */
  health: Health;
  /** Path of the worker's live log (follow it with `tail -F`). */
  logPath?: string;
  /** tmux window showing this worker, when the tmux integration is on. */
  tmuxWindow?: string;
  /** Last `get_state` probe (RPC workers only). */
  probe?: ProbeResult;
  /** Why the worker was killed (watchdog or user), if it was. */
  stalledReason?: string;
  killedBy?: "watchdog" | "user" | "budget" | "lead";
}

export interface RunOptions {
  label: string;
  delegate?: true;
  task: string;
  agent?: AgentDef;
  model?: string;
  cwd?: string;
  signal?: AbortSignal;
  thinking?: string;
  tier?: Tier;
  /** Override the agent's tool allowlist (e.g. read-only planning pass). */
  tools?: string[];
  /** Run over RPC so the worker can be steered while it works. */
  steerable?: boolean;
  /** Team context: enables the teammate messaging tools inside the child. */
  team?: { dir: string; mate: string };
  /** Team name this worker belongs to (for cross-process attach, ROADMAP #7). */
  teamName?: string;
  /** When set, the worker pi persists its session under this directory (ROADMAP #3). */
  sessionDir?: string;
  /** Concrete pi session file to resume (delegate resumeFrom). */
  sessionFile?: string;
  /** Per-worker raw event hook (delegate activity log / idle watchdog). */
  onEvent?: (ev: unknown) => void;
  /** Per-worker stderr hook (delegate activity watchdog). */
  onStderr?: (chunk: string) => void;
  /**
   * Resident worker key (e.g. "team/mate"). The first call starts a long-lived pi in `cwd`; later calls with the
   * same key run their task in that SAME process (context, tmux window and working directory carry over).
   * Turns of one resident run strictly one after another. `agent`, `tools`, `model` and `cwd` of the FIRST call
   * define the process; later calls only provide `task`, `label`, `signal`.
   */
  resident?: string;
}

export interface Job {
  id: string;
  kind: string;
  name: string;
  status: "running" | "done" | "failed" | "stopped";
  startedAt: number;
  endedAt?: number;
  result?: string;
  controller: AbortController;
}

/**
 * The one shared runtime. Every mode (delegate / team / workflow) launches workers
 * through here so concurrency, budget, cost accounting, tier routing, steering,
 * cancellation, background jobs and the live widget behave identically and cannot conflict.
 */
export class Runtime {
  readonly ledger: Ledger;
  readonly workers = new Map<number, WorkerInfo>();
  readonly jobs = new Map<string, Job>();
  agents = new Map<string, AgentDef>();
  /**
   * Re-reads agent files from disk. Set by the extension. resolveAgent() calls it so an agent file the lead
   * (or the user) created or edited after session start is picked up without a /reload.
   */
  reloadAgents?: () => Map<string, AgentDef>;
  /** Extension file team children load so they get the messaging tools. */
  extPath?: string;
  /** Model of the parent session ("provider/id"); workers fall back to it when nothing else is configured. */
  sessionModel?: string;
  childToolLimit?: () => readonly string[];
  onChange: () => void = () => undefined;
  onJobDone: (job: Job) => void = () => undefined;
  /** Fired when a background delegate run settles (wired by the extension to notify the lead). */
  onDelegateDone: (run: DelegateRunSummary) => void = () => undefined;
  /** Fired when a worker goes quiet, is killed as stalled, recovers, or a team supervision event fires (checkpoint/anomaly). The extension forwards it to the user and the lead agent — waking the lead when `wake` is set (supervision design, SPEC.md Step 2). */
  onAlert: (a: { kind: "quiet" | "stalled" | "recovered" | "message" | "supervision"; label: string; text: string; urgent?: boolean; wake?: boolean }) => void = () => undefined;
  private shutdown = new AbortController();
  private live = new Map<string, { steer(text: string): boolean; probe(timeoutMs?: number): Promise<ProbeResult> }>();
  private nextId = 1;
  private nextJob = 1;
  private steerPollTimer: ReturnType<typeof setInterval> | undefined;
  private readonly controllers = new Map<number, AbortController>();
  private statusTimer: ReturnType<typeof setTimeout> | undefined;
  /** Identifies this runtime's log directory: .pi/swarm/workers/<runId>/ */
  readonly runId = newRunId();
  /** When this runtime started — the reference point for the run-level budget.wallSec. */
  readonly startedAt = Date.now();
  readonly tmux: TmuxManager;
  private prunedLogs = false;
  /** M-4: the budget alert fires once, not once per worker. */
  private budgetAlerted = false;

  constructor(
    public readonly cwd: string,
    public config: SwarmConfig,
    public readonly projectTrusted: boolean,
    public readonly depth: number,
  ) {
    // F-4: usage events persist to .pi/swarm/ledger.jsonl so budgets survive restarts/resumes.
    this.ledger = new Ledger({
      budgetUsd: config.budgetUsd,
      budget: config.budget,
      file: path.join(cwd, ".pi", "swarm", "ledger.jsonl"),
    });
    this.tmux = new TmuxManager(cwd, config.tmux ?? { enabled: false });
  }

  /** Effective monitor settings (defaults + swarm.json overrides). */
  monitorConfig(): MonitorConfig {
    return { ...DEFAULT_MONITOR, ...(this.config.monitor ?? {}) };
  }

  /** onChange + a throttled status snapshot for the tmux monitor window. */
  private emitChange(): void {
    this.onChange();
    if (!this.tmux.enabled || this.statusTimer) return;
    this.statusTimer = setTimeout(() => {
      this.statusTimer = undefined;
      try {
        fs.mkdirSync(workersDir(this.cwd), { recursive: true });
        const lines = this.statusLines();
        fs.writeFileSync(statusFile(this.cwd), `${lines.join("\n")}\n\n(updated ${new Date().toLocaleTimeString()} · attach: ${this.tmux.attachCommand()})\n`);
      } catch {
        /* best-effort */
      }
    }, 1000);
    this.statusTimer.unref?.();
  }

  get signal(): AbortSignal {
    return this.shutdown.signal;
  }

  /** Abort every running worker and job. A fresh controller is installed so later runs still work. */
  abortAll(_reason: string): void {
    this.shutdown.abort();
    this.shutdown = new AbortController();
    void this.closeResidents();
    for (const j of this.jobs.values()) if (j.status === "running") j.controller.abort();
    // F-5: wake queued workers and mark them aborted so none of them relaunches.
    this.waiters.splice(0).forEach((w) => {
      w.aborted = true;
      w.resolve();
    });
    this.onChange();
  }

  /**
   * Resolve an agent name. With config.customRolesOnly (default) only project-defined agents are usable: built-ins
   * and global user agents are examples, and a missing agent is an error — the lead must define the role first
   * with swarm_agent (or pass an inline role on swarm_delegate, signalled by opts.inlineRole).
   */
  resolveAgent(name: string | undefined, opts: { inlineRole?: boolean; allowBuiltin?: boolean } = {}): AgentDef | undefined {
    const strict = this.config.customRolesOnly;
    // D3: swarm_delegate may fall back to the 5 built-in example roles; team/workflow stay strict.
    const builtinOk = opts.allowBuiltin === true;
    if (!name) {
      if (strict && !opts.inlineRole) {
        throw new Error(
          `No agent given. Custom roles are required in this project: define the role you need with swarm_agent ` +
            `({ action: "define", name, description, tools, prompt }) and pass it as agent, or give an inline role (swarm_delegate task \`role\`; swarm_team teammate / swarm_workflow stage \`systemPrompt\`). ` +
            `Project agents: ${this.projectAgentNames().join(", ") || "(none yet)"}.`,
        );
      }
      return undefined;
    }
    this.refreshAgents();
    let a = this.agents.get(name);
    if (strict && builtinOk && a?.source !== "project") {
      if (opts.inlineRole) return undefined;
      a = BUILT_IN_AGENTS.find((role) => role.name === name) ?? a;
    }
    if (!a) {
      throw new Error(
        `Unknown agent "${name}". Project agents: ${this.projectAgentNames().join(", ") || "(none yet)"}. ` +
          (strict
            ? builtinOk
              ? `Built-in fallbacks for swarm_delegate: reviewer, researcher, planner, oracle, worker. Define it first: swarm_agent({ action: "define", name: "${name}", description, tools, prompt }).`
              : `Define it first: swarm_agent({ action: "define", name: "${name}", description, tools, prompt }). Use swarm_agent action="examples" to see example roles.`
            : `Built-ins (reviewer, researcher, planner, oracle, worker) always work; define your own with swarm_agent or a .md file in .pi/agents. See docs/CUSTOM-AGENTS.md.`),
      );
    }
    if (strict && a.source !== "project" && !(builtinOk && a.source === "builtin")) {
      throw new Error(
        `Agent "${name}" is a ${a.source === "builtin" ? "built-in example" : "global user agent"}, not a project role. ` +
          `This project requires roles you define for it: swarm_agent({ action: "define", name: "${name}", from: "${name}", ... }) ` +
          `copies it into .pi/agents as a starting point you then adapt (or set "customRolesOnly": false in swarm.json). ` +
          `Project agents: ${this.projectAgentNames().join(", ") || "(none yet)"}.`,
      );
    }
    return a;
  }

  /**
   * Resolve the agent for a teammate / workflow stage / delegate task: a named project role, an inline role
   * (`systemPrompt`, optionally with `tools`), or both (inline text is appended to the named role). In custom-roles-only
   * mode a role is required: a name or an inline systemPrompt (tools alone are not a role).
   */
  agentFor(spec: { agent?: string; systemPrompt?: string; tools?: string[] }, label: string): AgentDef | undefined {
    const inline = !!spec.systemPrompt?.trim();
    return this.inlineAgent(this.resolveAgent(spec.agent, { inlineRole: inline }), { role: spec.systemPrompt, tools: spec.tools }, label);
  }

  projectAgentNames(): string[] {
    return [...this.agents.values()].filter((x) => x.source === "project").map((x) => x.name);
  }

  /** Re-discover agent files; keeps the previous set if discovery throws. */
  refreshAgents(): void {
    if (!this.reloadAgents) return;
    try {
      this.agents = this.reloadAgents();
    } catch {
      /* keep the cached agents */
    }
  }

  /**
   * Build a one-off role for a single call. `base` (a named agent) supplies defaults; `role` is appended to
   * (or replaces, when there is no base) the system prompt; `tools` replaces the tool allowlist.
   */
  inlineAgent(base: AgentDef | undefined, spec: { role?: string; tools?: string[]; tier?: Tier }, label: string): AgentDef | undefined {
    if (!spec.role?.trim() && spec.tools === undefined && !spec.tier) return base;
    const role = spec.role?.trim();
    return {
      name: base?.name ?? label,
      description: base?.description ?? "inline role",
      tools: spec.tools ?? base?.tools,
      model: base?.model,
      tier: spec.tier ?? base?.tier,
      systemPrompt: [base?.systemPrompt?.trim(), role].filter(Boolean).join("\n\n"),
      source: "inline",
      filePath: "(inline)",
    };
  }

  /**
   * RT-L1: the built-in READ-ONLY reviewer used when reviewPolicy is "strict" (the default) but no
   * `reviewer` is configured in swarm.json — strict must never silently skip review. Inline source,
   * so it also works with customRolesOnly. Callers must announce its use (log/doctor/summary).
   */
  defaultReviewer(): AgentDef {
    const a = this.inlineAgent(undefined, {
      role: [
        "You are the DEFAULT independent reviewer (active because reviewPolicy=strict but no `reviewer` is set in swarm.json). You did NOT write the change under review.",
        "You are READ-ONLY: never modify files, never run commands that change anything.",
        "Check the diff against the task: correctness, missed requirements, concurrency/error-handling bugs, unsafe or risky code, missing tests. Be concrete (file:line).",
        "Your VERY LAST LINE must be exactly `VERDICT: PASS` or `VERDICT: FAIL` (nothing after it). Use FAIL only for real defects that must be fixed; list them above the verdict.",
      ].join("\n"),
      tools: ["read", "grep", "find", "ls"],
    }, "swarm-default-reviewer");
    if (!a) throw new Error("internal: defaultReviewer could not be built");
    return a;
  }

  /** Send a new instruction to a running steerable worker. Returns false if it is not running. */
  steer(label: string, text: string): boolean {
    return this.live.get(label)?.steer(text) ?? false;
  }

  steerableLabels(): string[] {
    return [...this.live.keys()];
  }

  /** Live resident workers by key, and the per-key chain that serialises their turns. */
  private residents = new Map<string, ResidentWorker>();
  private residentChains = new Map<string, Promise<unknown>>();
  /** N-2: resident hygiene — per-key stats for recycling decisions + recent outputs for handover. */
  private residentStats = new Map<string, ResidentStats>();
  private residentOutputs = new Map<string, string[]>();

  // F-5: one global semaphore so team + delegate + workflow together never exceed
  // maxConcurrency worker processes. Slots wrap the whole launch-and-reap window.
  private inFlight = 0;
  private waiters: Array<{ resolve(): void; aborted: boolean }> = [];
  private queued = 0;

  private async acquireSlot(signal?: AbortSignal): Promise<boolean> {
    const cap = Math.max(1, this.config.maxConcurrency);
    while (this.inFlight >= cap) {
      if (signal?.aborted) return false;
      this.queued++;
      const w = { resolve: () => {}, aborted: false };
      try {
        await new Promise<void>((resolve) => {
          w.resolve = resolve;
          this.waiters.push(w);
        });
      } finally {
        this.queued--;
        const i = this.waiters.indexOf(w);
        if (i >= 0) this.waiters.splice(i, 1);
      }
      // abortAll() wakes waiters and marks them: a woken-while-aborted worker must not relaunch.
      if (w.aborted) return false;
    }
    if (signal?.aborted) return false;
    this.inFlight++;
    return true;
  }

  private releaseSlot(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.waiters.shift()?.resolve();
  }

  /** Run a task. Residents run their turns strictly in order; everything else runs immediately. */
  run(opts: RunOptions): Promise<WorkerResult> {
    const key = opts.resident;
    if (!key) return this.runOnce(opts);
    const prev = this.residentChains.get(key) ?? Promise.resolve();
    const next = prev.then(() => this.runOnce(opts));
    this.residentChains.set(key, next.catch(() => undefined));
    return next;
  }

  /** Is a live resident worker running under this key? */
  hasResident(key: string): boolean {
    const w = this.residents.get(key);
    return !!w && !w.dead;
  }

  /** End resident workers (all, or those whose key starts with `prefix`). Their tmux windows stay open on a shell. */
  async closeResidents(prefix = ""): Promise<void> {
    const keys = [...this.residents.keys()].filter((k) => k.startsWith(prefix));
    await Promise.all(
      keys.map(async (k) => {
        const w = this.residents.get(k);
        this.residents.delete(k);
        this.residentStats.delete(k);
        this.residentOutputs.delete(k);
        await w?.close().catch(() => undefined);
      }),
    );
  }

  /**
   * Get (or start) the resident worker for `key`. Returns the worker AND the task text to run:
   * N-2 hygiene may recycle the worker here — when it does, the next task is prefixed with a
   * bounded handover summary, and the caller must use the returned task (not opts.task).
   */
  private async obtainResident(key: string, wopts: WorkerOptions, ctlDir: string): Promise<{ w: ResidentWorker; task: string }> {
    const existing = this.residents.get(key);
    if (existing && !existing.dead) {
      // N-2: check if this resident should be recycled.
      const stats = this.residentStats.get(key);
      if (stats && needsRecycle(stats, this.config.resident)) {
        // Build handover from recent outputs and close the old worker.
        const outputs = this.residentOutputs.get(key) ?? [];
        const handover = buildHandover(outputs);
        await existing.close().catch(() => undefined);
        this.residents.delete(key);
        // Reset stats for the new resident.
        this.residentStats.set(key, emptyResidentStats());
        this.residentOutputs.set(key, []);
        // Prepend handover to the task so the new worker has context.
        if (handover) wopts.task = handover + wopts.task;
      } else {
        return { w: existing, task: wopts.task };
      }
    }
    const ropts = { ...wopts, label: key, persistent: true, task: "", signal: undefined };
    const tw = this.tmux.enabled ? await TmuxWorker.start(ropts, { tmux: this.tmux, ctlDir, approve: this.projectTrusted }) : undefined;
    const w: ResidentWorker = tw ?? (await RpcWorker.start(ropts));
    this.residents.set(key, w);
    if (!this.residentStats.has(key)) {
      this.residentStats.set(key, emptyResidentStats());
      this.residentOutputs.set(key, []);
    }
    return { w, task: wopts.task };
  }

  private async runOnce(opts: RunOptions): Promise<WorkerResult> {
    const cwd = opts.cwd ?? this.cwd;
    if (this.ledger.exceeded()) {
      return {
        label: opts.label,
        status: "failed",
        output: "",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
        exitCode: null,
        cwd,
        error: `${this.ledger.blockReason() ?? "budget exceeded"}; raise the budget in swarm.json or run /swarm reset-cost — parked team tasks resume once you do`,
      };
    }
    // M-4: run-level wall clock (budget.wallSec) — blocks new launches once the runtime has lived long enough.
    const wallSec = this.config.budget?.wallSec;
    if (wallSec !== undefined && Date.now() - this.startedAt >= wallSec * 1000) {
      return {
        label: opts.label,
        status: "failed",
        output: "",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
        exitCode: null,
        cwd,
        error: `run wall-time budget reached: ${formatDuration(Date.now() - this.startedAt)} of ${formatDuration(wallSec * 1000)}; raise budget.wallSec in swarm.json or run /swarm reset-cost`,
      };
    }
    const empty = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 } as const;
    // F-5: wait for a global slot. Aborted (or shutting down) while queued → no launch.
    if (!(await this.acquireSlot(opts.signal))) {
      return { label: opts.label, status: "aborted", output: "", usage: { ...empty }, exitCode: null, cwd };
    }
    const info: WorkerInfo = {
      id: this.nextId++,
      label: opts.label,
      status: "running",
      startedAt: Date.now(),
      last: "starting…",
      steerable: !!opts.steerable,
      sessionDir: opts.sessionDir,
      team: opts.teamName,
      tracker: new ActivityTracker(),
      health: "active",
      cwd,
    };
    this.workers.set(info.id, info);

    // Live log (+ optional tmux window) so the worker can be inspected while it runs.
    if (!this.prunedLogs) {
      this.prunedLogs = true;
      pruneOldRuns(this.cwd, this.runId);
    }
    const log = new WorkLog(path.join(workersDir(this.cwd), this.runId), opts.label);
    info.logPath = log.path;
    this.persistWorker(info);
    this.emitChange();

    const ctl = new AbortController();
    this.controllers.set(info.id, ctl);
    const signals = [this.signal, opts.signal, ctl.signal].filter((s): s is AbortSignal => s !== undefined);
    const signal = signals.length === 1 ? (signals[0] as AbortSignal) : AbortSignal.any(signals);

    const requestedTools = opts.tools ?? opts.agent?.tools ?? this.config.workerTools;
    const limit = this.childToolLimit?.();
    const limitedTools = limit ? (requestedTools ?? limit).filter((tool) => limit.includes(tool)) : requestedTools;
    const contextTools = opts.delegate && limit && requestedTools?.length
      ? this.config.delegate.contextTools.filter((tool) => limit.includes(tool))
      : [];
    const baseTools = limitedTools ? [...new Set([...limitedTools, ...contextTools])] : limitedTools;
    const tier = opts.tier ?? opts.agent?.tier ?? pickTier(limitedTools);
    const model = opts.model ?? opts.agent?.model ?? this.config.models[tier] ?? this.config.models.worker ?? this.sessionModel;
    const childDepth = this.depth + 1;
    const canNest = opts.delegate === true && childDepth < this.config.delegate.maxDepth;
    const delegateTools = canNest ? DELEGATE_TOOL_NAMES.filter((tool) => !limit || limit.includes(tool)) : [];
    const tools = baseTools && [...new Set([
      ...baseTools.filter((tool) => !DELEGATE_TOOL_NAMES.includes(tool)),
      ...(opts.team ? CHILD_TOOL_NAMES : []),
      ...delegateTools,
    ])];

    const wopts = {
      label: opts.label,
      task: opts.task,
      cwd,
      systemPrompt: opts.agent?.systemPrompt,
      model,
      thinking: opts.thinking,
      tools,
      signal,
      depth: this.depth,
      sessionFile: opts.sessionFile,
      extPath: opts.team || this.tmux.enabled || canNest ? this.extPath : undefined,
      env: {
        ...(opts.team ? { [TEAM_DIR_ENV]: opts.team.dir, [MATE_ENV]: opts.team.mate } : {}),
        [DELEGATE_MAX_DEPTH_ENV]: canNest ? String(this.config.delegate.maxDepth) : "0",
      },
      envFilter: this.config.workerEnv, // RT-16: workers inherit only the allowlisted env
      onUsage: (d: Partial<Usage>) => {
        this.ledger.add(d, { label: opts.label, model });
        // M-4: one worker crossing the budget stops IT — cleanly, as a resumable abort — never the
        // whole runtime. The launch pre-check above is the global stop for new work.
        if (this.ledger.exceeded() && !info.killedBy) {
          const reason = this.ledger.blockReason() ?? "budget exceeded";
          info.killedBy = "budget";
          info.stalledReason = reason;
          log.note(`✖ ${reason} — stopping this worker; new launches are blocked`);
          if (!this.budgetAlerted) {
            this.budgetAlerted = true;
            this.alert("stalled", opts.label, `${reason}; stopping ${opts.label}. Other running workers end at their next usage event; parked team tasks resume once you raise the budget or run /swarm reset-cost.`);
          }
          ctl.abort();
        }
        this.emitChange();
      },
      onProgress: (line: string) => {
        if (line) info.last = firstLine(line, 60);
        this.emitChange();
      },
      onEvent: (ev: unknown) => {
        opts.onEvent?.(ev);
        const before = info.tracker.phase;
        info.tracker.feed(ev);
        log.event(ev);
        if (info.health !== "active") {
          // Any sign of life clears a quiet flag immediately (the watchdog tick would take up to tickMs).
          info.health = "active";
          log.note("worker is active again");
          this.persistWorker(info);
          this.emitChange();
        } else if (info.tracker.phase !== before) this.emitChange();
      },
      onStderr: (chunk: string) => {
        opts.onStderr?.(chunk);
        log.stderr(chunk);
      },
      sessionDir: opts.sessionDir,
    };

    this.ensureSteerPolling();
    const watchdog = this.startWatchdog(info, ctl, log, opts.label);

    try {
      let res: WorkerResult;
      // With tmux on, EVERY worker (one-shot or team) is a real interactive pi in its own tmux window.
      const ctlDir = path.join(workersDir(this.cwd), this.runId, `${safeFileName(opts.resident ?? opts.label)}.ctl`);
      if (opts.resident) {
        // Resident teammate: one long-lived pi; this call is one more task for it.
        const { w, task } = await this.obtainResident(opts.resident, wopts, ctlDir);
        info.tmuxWindow = w.window || undefined;
        info.steerable = true;
        this.live.set(opts.label, w);
        this.persistWorker(info);
        this.emitChange();
        if (opts.team) setPresence(opts.team.dir, opts.team.mate, "working");
        try {
          res = await w.turn(task, {
            label: opts.label,
            signal,
            onUsage: wopts.onUsage,
            onProgress: wopts.onProgress,
            onEvent: wopts.onEvent,
            onStderr: wopts.onStderr,
          });
          // N-2: update resident stats after a successful turn.
          const stats = this.residentStats.get(opts.resident) ?? emptyResidentStats();
          stats.tasks++;
          stats.tokens += res.usage.input + res.usage.output;
          this.residentStats.set(opts.resident, stats);
          // Keep the last 3 outputs for handover.
          const outputs = this.residentOutputs.get(opts.resident) ?? [];
          outputs.push(res.output);
          if (outputs.length > 3) outputs.shift();
          this.residentOutputs.set(opts.resident, outputs);
        } finally {
          this.live.delete(opts.label);
          if (opts.team) setPresence(opts.team.dir, opts.team.mate, w.dead ? null : "idle");
        }
      } else {
      const tw = this.tmux.enabled ? await TmuxWorker.start(wopts, { tmux: this.tmux, ctlDir, approve: this.projectTrusted }) : undefined;
      if (tw) {
        info.tmuxWindow = tw.window;
        info.steerable = true; // the window accepts steering whatever the caller asked for
        this.live.set(opts.label, tw);
        this.persistWorker(info);
        this.emitChange();
        try {
          res = await tw.result;
        } finally {
          this.live.delete(opts.label);
        }
      } else if (opts.steerable) {
        // tmux off or unusable: fall back to a headless worker; keep the log-follower window if tmux is on.
        if (this.tmux.enabled) info.tmuxWindow = this.tmux.openWorker(opts.label, log.path, log.doneFile, cwd);
        const w = await RpcWorker.start(wopts);
        this.live.set(opts.label, w);
        try {
          res = await w.result;
        } finally {
          this.live.delete(opts.label);
        }
      } else {
        if (this.tmux.enabled) info.tmuxWindow = this.tmux.openWorker(opts.label, log.path, log.doneFile, cwd);
        res = await runWorkerProcess(wopts);
      }
      }
      // A worker we killed (stall watchdog or /swarm kill) is a FAILURE, not an abort: team mode retries
      // failures with the reason injected, while an abort just parks the task as pending.
      if (info.killedBy === "budget" && res.status === "aborted") {
        // M-4: a budget stop stays an ABORT so team mode parks the task as pending — resumable once
        // the budget is raised — while the reason rides along for the lead/user.
        res = { ...res, error: res.error ?? `budget: ${info.stalledReason ?? "exceeded"}` };
      } else if (info.killedBy === "lead" && res.status === "aborted") {
        // Step 4: a lead abort (reassign / abort_worker) also stays an ABORT so the task parks as
        // pending and stays re-claimable — deliberately NOT an auto-retry like a watchdog/user kill.
        res = { ...res, error: res.error ?? `lead: ${info.stalledReason ?? "aborted by lead"}` };
      } else if (info.killedBy && res.status === "aborted") {
        res = { ...res, status: "failed", error: `${info.killedBy === "watchdog" ? "stalled" : "killed"}: ${info.stalledReason ?? "no reason"}` };
      }
      info.status = res.status;
      return res;
    } finally {
      clearInterval(watchdog);
      this.controllers.delete(info.id);
      if (info.status === "running") info.status = "failed";
      info.endedAt = Date.now();
      log.close(info.status, info.stalledReason);
      this.persistWorker(info);
      this.prune();
      this.releaseSlot(); // F-5: free the global slot, wake the next queued worker
      this.emitChange();
    }
  }

  alert(kind: "quiet" | "stalled" | "recovered" | "message" | "supervision", label: string, text: string, urgent = false, wake = false): void {
    try {
      this.onAlert({ kind, label, text, urgent, wake });
    } catch {
      /* alert delivery must never break a run */
    }
  }

  /** Persist a worker's state for cross-process attach (team workers only). */
  private persistWorker(info: WorkerInfo): void {
    if (!info.team) return;
    const snap = info.tracker.snapshot();
    writeWorkerState(this.cwd, info.team, {
      label: info.label, status: info.status, startedAt: info.startedAt, endedAt: info.endedAt, last: info.last, steerable: info.steerable,
      sessionDir: info.sessionDir,
      health: info.status === "running" ? info.health : undefined,
      phase: info.status === "running" ? describePhase(snap) : undefined,
      lastActivityAt: snap.lastActivityAt,
      logPath: info.logPath,
    });
  }

  /**
   * Per-worker watchdog. Every tick it judges the worker from its event stream: quiet after idleWarnSec,
   * stalled after idleKillSec (phase-aware: long tools and slow model calls get more slack). For RPC workers
   * it additionally asks `get_state`, which separates "process hung" from "model/tool just slow".
   */
  private startWatchdog(info: WorkerInfo, ctl: AbortController, log: WorkLog, label: string): ReturnType<typeof setInterval> {
    const cfg = this.monitorConfig();
    let ticking = false;
    let lastProbeAt = 0;
    let nudged = false;

    const tick = async (): Promise<void> => {
      if (ticking || info.status !== "running" || info.killedBy) return;
      ticking = true;
      try {
        let a = assess(info.tracker.snapshot(), cfg);
        if (a.health !== info.health) {
          info.health = a.health;
          if (a.health === "quiet") {
            // RT-L4: probe NOW so the alert can say whether this is a slow model call or a real hang.
            let probeNote = "";
            const rpc0 = this.live.get(label);
            if (cfg.probe && rpc0) {
              lastProbeAt = Date.now();
              const p = await rpc0.probe();
              info.probe = p;
              probeNote = ` [${describeProbe(p)}]`;
              log.note(`probe: ${describeProbe(p)}`);
            }
            log.note(`quiet: ${a.reason}${probeNote} (kill at ${a.killMs ? formatDuration(a.killMs) : "never"})`);
            this.alert("quiet", label, `${label} looks quiet: ${a.reason}${probeNote}. Not killed yet (kill at ${a.killMs ? formatDuration(a.killMs) : "never"}). Inspect: /swarm open ${label}`);
          } else if (a.health === "active") {
            log.note("worker is active again");
            this.alert("recovered", label, `${label} is active again.`);
          }
          this.persistWorker(info);
          this.emitChange();
        }
        if (a.health === "active") {
          nudged = false;
          return;
        }

        const rpc = this.live.get(label);
        if (cfg.probe && rpc && Date.now() - lastProbeAt > 30_000) {
          lastProbeAt = Date.now();
          const p = await rpc.probe();
          info.probe = p;
          log.note(`probe: ${describeProbe(p)}`);
          if (cfg.nudge && !nudged && p.responsive && !p.isStreaming && !p.isCompacting && info.tracker.phase !== "tool") {
            nudged = true;
            rpc.steer(`[swarm monitor] No activity from you for ${formatDuration(a.idleMs)}. If something is blocking you, say what; otherwise continue with the task.`);
            log.note("sent a status nudge (steer)");
          }
          a = assess(info.tracker.snapshot(), cfg); // events may have arrived while probing
        }

        if (a.health === "stalled" && info.status === "running" && !info.killedBy) {
          const probeNote = info.probe ? ` [${describeProbe(info.probe)}]` : "";
          info.killedBy = "watchdog";
          info.stalledReason = `${a.reason}${probeNote}`;
          info.health = "stalled";
          log.note(`✖ killing worker: ${info.stalledReason}`);
          this.alert("stalled", label, `${label} was stalled and has been stopped: ${info.stalledReason}. It will be reported as failed${info.team ? " and retried per maxAttempts" : ""}.`, false, !!info.team);
          this.persistWorker(info);
          this.emitChange();
          ctl.abort();
        }
      } finally {
        ticking = false;
      }
    };

    const timer = setInterval(() => void tick(), Math.max(20, cfg.tickMs));
    timer.unref?.();
    return timer;
  }

  /** Find a worker by exact label, else by unique substring; prefers running workers. */
  findWorker(query: string): WorkerInfo | undefined {
    const all = [...this.workers.values()].reverse(); // newest first
    const pick = (pred: (w: WorkerInfo) => boolean) => all.find((w) => w.status === "running" && pred(w)) ?? all.find(pred);
    return pick((w) => w.label === query) ?? pick((w) => w.label.includes(query));
  }

  /** Kill one running worker (reported as a failure so team mode retries it). */
  killWorker(label: string, reason = "killed by user", by: "user" | "lead" = "user"): boolean {
    const w = this.findWorker(label);
    if (!w || w.status !== "running") return false;
    const ctl = this.controllers.get(w.id);
    if (!ctl) return false;
    w.killedBy = by;
    w.stalledReason = reason;
    ctl.abort();
    return true;
  }

  /** Human-readable inspection card for one worker (used by `/swarm open`). */
  inspect(label: string, lines = 25): string | undefined {
    const w = this.findWorker(label);
    if (!w) return undefined;
    const now = Date.now();
    const snap = w.tracker.snapshot(now);
    const cfg = this.monitorConfig();
    const a = assess(snap, cfg);
    const out: string[] = [];
    out.push(`${w.label} — ${w.status}${w.status === "running" ? ` · health: ${w.health}` : ""}`);
    out.push(`  running ${formatDuration((w.endedAt ?? now) - w.startedAt)} · ${snap.events} events · ${snap.toolCalls} tool calls${w.steerable ? " · steerable ⇄" : " · one-shot (not steerable)"}`);
    if (w.status === "running") {
      out.push(`  doing: ${describePhase(snap)} · last event ${formatDuration(snap.idleMs)} ago (${snap.lastEventType ?? "none yet"})`);
      out.push(`  watchdog: warn ${a.warnMs ? formatDuration(a.warnMs) : "off"} · kill ${a.killMs ? formatDuration(a.killMs) : "off"} (for this phase)`);
    }
    if (w.probe) out.push(`  last probe: ${describeProbe(w.probe)}${w.probe.at ? ` (${formatDuration(now - w.probe.at)} ago)` : ""}`);
    if (w.stalledReason) out.push(`  ${w.killedBy === "user" ? "killed" : "stalled"}: ${w.stalledReason}`);
    if (w.logPath) out.push(`  log: ${w.logPath}`, `  follow: tail -F '${w.logPath}'`);
    if (w.tmuxWindow) out.push(`  tmux: ${this.tmux.attachCommand()}  (window "${w.tmuxWindow}")`);
    if (w.cwd) out.push(`  cwd: ${w.cwd}`);
    if (w.status === "running") out.push(`  talk to it: /swarm say ${w.label} <text>${w.steerable ? "" : "   (not available for one-shot workers)"} · stop it: /swarm kill ${w.label}`);
    const t = w.logPath ? tailLog(w.logPath, lines) : [];
    out.push("", t.length ? `── last ${t.length} log lines ──` : "(log is empty)", ...t);
    return out.join("\n");
  }

  /** Table of every running worker's health, for `/swarm monitor`. */
  monitorLines(): string[] {
    const cfg = this.monitorConfig();
    const now = Date.now();
    const head = `monitor: warn ${cfg.idleWarnSec ? `${cfg.idleWarnSec}s` : "off"} · kill ${cfg.idleKillSec ? `${cfg.idleKillSec}s` : "off"} · slow-phase ×${cfg.slowPhaseFactor} · max ${cfg.maxWorkerSec ? `${cfg.maxWorkerSec}s` : "off"} · probe ${cfg.probe ? "on" : "off"} · nudge ${cfg.nudge ? "on" : "off"}`;
    const running = [...this.workers.values()].filter((w) => w.status === "running");
    if (!running.length) return [head, "no running workers"];
    const badge = { active: "●", quiet: "⚠", stalled: "✖" } as const;
    return [
      head,
      ...running.map((w) => {
        const s = w.tracker.snapshot(now);
        const probe = w.probe ? ` · probe: ${w.probe.responsive ? "responsive" : "NO ANSWER"}` : "";
        return `${badge[w.health]} ${w.label}${w.steerable ? " ⇄" : ""}  ${describePhase(s)} · idle ${formatDuration(s.idleMs)} · ${s.events} ev${probe}`;
      }),
    ];
  }

  /** Turn the tmux integration on/off at runtime. Returns a message for the user. */
  setTmux(enabled: boolean): { ok: boolean; message: string } {
    if (!enabled) {
      this.tmux.enabled = false;
      return { ok: true, message: "tmux windows off for new workers (existing session left as is; `/swarm tmux kill` removes it)." };
    }
    if (!this.tmux.available()) return { ok: false, message: "tmux was not found on PATH — install tmux to use this feature." };
    this.tmux.enabled = true;
    if (!this.tmux.ensureSession()) return { ok: false, message: "could not create the tmux session." };
    for (const w of this.workers.values()) {
      if (w.status === "running" && w.logPath && !w.tmuxWindow) {
        w.tmuxWindow = this.tmux.openWorker(w.label, w.logPath, `${w.logPath}.done`, this.cwd);
      }
    }
    this.emitChange();
    return { ok: true, message: `tmux on. Watch everything in another terminal:  ${this.tmux.attachCommand()}` };
  }

  /** Run `fn` in the background; the lead is notified through `onJobDone` when it settles. */
  startJob(kind: string, name: string, fn: (signal: AbortSignal) => Promise<string>, team?: string): Job {
    const job: Job = { id: `job-${this.nextJob++}`, kind, name, status: "running", startedAt: Date.now(), controller: new AbortController() };
    this.jobs.set(job.id, job);
    if (team) writeJobState(this.cwd, team, { id: job.id, kind, name, status: "running", startedAt: job.startedAt });
    void (async () => {
      try {
        job.result = await fn(job.controller.signal);
        job.status = job.controller.signal.aborted ? "stopped" : "done";
      } catch (e) {
        job.result = e instanceof Error ? e.message : String(e);
        job.status = job.controller.signal.aborted ? "stopped" : "failed";
      } finally {
        job.endedAt = Date.now();
        if (team) writeJobState(this.cwd, team, { id: job.id, kind, name, status: job.status, startedAt: job.startedAt, endedAt: job.endedAt, result: job.result });
        this.onChange();
        try {
          this.onJobDone(job);
        } catch {
          /* notification failures must not crash the process */
        }
      }
    })();
    return job;
  }

  stopJob(id: string): boolean {
    const j = this.jobs.get(id);
    if (!j || j.status !== "running") return false;
    j.controller.abort();
    return true;
  }

  runningJobs(): Job[] {
    return [...this.jobs.values()].filter((j) => j.status === "running");
  }

  /** Keep running workers plus the 4 most recently finished. */
  private prune(): void {
    const done = [...this.workers.values()].filter((w) => w.status !== "running").sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
    for (const w of done.slice(4)) this.workers.delete(w.id);
  }

  running(): number {
    return [...this.workers.values()].filter((w) => w.status === "running").length;
  }

  // ---- Cross-process attach (ROADMAP #7) ----

  /** Start polling for disk-based steer commands (lazy, idempotent). */
  private ensureSteerPolling(): void {
    if (this.steerPollTimer) return;
    this.steerPollTimer = setInterval(() => this.pollSteerCommands(), 1000);
    this.steerPollTimer.unref?.();
  }

  /** Check for pending steer commands for every running steerable worker and apply them. */
  pollSteerCommands(): void {
    for (const team of listRunningTeams(this.cwd)) {
      const runningInfo = readTeamRunning(this.cwd, team);
      if (!runningInfo) continue;
      for (const w of readTeamWorkers(this.cwd, team)) {
        if (!w.steerable || w.status !== "running") continue;
        const text = pollSteerCommands(this.cwd, team, w.label);
        if (text) this.steer(w.label, text);
      }
    }
  }

  /** List teams that currently have an active run (attachable from a second session). */
  listAttachableTeams(): string[] {
    return listRunningTeams(this.cwd);
  }

  /** Get a team's running info (undefined if not running). */
  getTeamRunning(team: string): { team: string; startedAt: number; mates: string[] } | undefined {
    const info = readTeamRunning(this.cwd, team);
    if (!info) return undefined;
    return { team: info.team, startedAt: info.startedAt, mates: info.mates };
  }

  /** Get all workers for a team (from disk). */
  getTeamWorkers(team: string): WorkerAttachInfo[] {
    return readTeamWorkers(this.cwd, team);
  }

  /** Get all jobs for a team (from disk). */
  getTeamJobs(team: string): JobAttachInfo[] {
    return readTeamJobs(this.cwd, team);
  }

  /** Queue a steer command for a worker on a team (cross-process). Returns false if the team is not running. */
  steerCrossProcess(team: string, label: string, text: string): boolean {
    if (!listRunningTeams(this.cwd).includes(team)) return false;
    writeSteerCommand(this.cwd, team, label, text);
    return true;
  }

  /** Per-agent cost breakdown (for `/swarm cost` and the widget). */
  agentCosts(): Record<string, number> {
    const byAgent = this.ledger.snapshotByAgent();
    const out: Record<string, number> = {};
    for (const [a, u] of Object.entries(byAgent)) out[a] = u.cost;
    return out;
  }

  /** Header lines shared by the live widget and `/swarm status`. */
  private headerLines(runningCount: number, jobCount: number): string[] {
    const u = this.ledger.snapshot();
    const budget = this.ledger.budgetUsd !== undefined ? ` / ${formatUsd(this.ledger.budgetUsd)}` : "";
    const jobTxt = jobCount ? ` · ${jobCount} bg job${jobCount > 1 ? "s" : ""}` : "";
    const queueTxt = this.queued > 0 ? ` · ${this.queued} queued (maxConcurrency=${this.config.maxConcurrency})` : "";
    const lines = [`swarm  ${runningCount} running${queueTxt}${jobTxt} · ${formatUsd(u.cost)}${budget} · ↑${formatTokens(u.input)} ↓${formatTokens(u.output)}`];
    const costs = this.agentCosts();
    if (Object.keys(costs).length > 1) {
      lines.push(`  by agent: ${Object.entries(costs).map(([a, c]) => `${a}=${formatUsd(c)}`).join("  ")}`);
    }
    return lines;
  }

  private workerRows(list: WorkerInfo[]): string[] {
    const icon = { running: "●", ok: "✓", failed: "✗", aborted: "◌" } as const;
    return list.map((w) => {
      const secs = Math.round(((w.endedAt ?? Date.now()) - w.startedAt) / 1000);
      return `${icon[w.status]} ${w.label}${w.steerable ? " ⇄" : ""} ${secs}s  ${w.last}`;
    });
  }

  /**
   * Lines for the single live widget: live activity only — running workers and
   * running background jobs. Finished workers are dropped immediately so the
   * widget collapses to nothing once the swarm settles; their outcome has
   * already reached the conversation through the delegate tool result, and the
   * recent history stays inspectable via `/swarm status` and `/swarm board`.
   */
  widgetLines(): string[] {
    const jobs = this.runningJobs();
    const running = [...this.workers.values()].filter((w) => w.status === "running");
    if (running.length === 0 && jobs.length === 0) return [];
    return [...this.headerLines(running.length, jobs.length), ...this.workerRows(running.slice(-8))];
  }

  /** Full status lines for the explicit `/swarm status` command: activity header plus the last workers, including recently finished ones. */
  statusLines(): string[] {
    const jobs = this.runningJobs();
    const all = [...this.workers.values()];
    const running = all.filter((w) => w.status === "running").length;
    return [...this.headerLines(running, jobs.length), ...this.workerRows(all.slice(-8))];
  }
}
