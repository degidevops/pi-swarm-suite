import type { MonitorConfig } from "./core/monitor.ts";
import type { TmuxConfig } from "./core/tmux.ts";

export type Tier = "lead" | "worker" | "cheap";

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  turns: number;
}

export const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 });

export function addUsage(a: Usage, b: Partial<Usage>): Usage {
  return {
    input: a.input + (b.input ?? 0),
    output: a.output + (b.output ?? 0),
    cacheRead: a.cacheRead + (b.cacheRead ?? 0),
    cacheWrite: a.cacheWrite + (b.cacheWrite ?? 0),
    cost: a.cost + (b.cost ?? 0),
    turns: a.turns + (b.turns ?? 0),
  };
}

export type WorkerStatus = "ok" | "failed" | "aborted";

export interface WorkerResult {
  label: string;
  status: WorkerStatus;
  output: string;
  usage: Usage;
  model?: string;
  error?: string;
  exitCode: number | null;
  cwd: string;
}

export interface AgentDef {
  name: string;
  description: string;
  tools?: string[];
  model?: string;
  systemPrompt: string;
  /** Model tier: lets config.models route this agent to a strong/mid/cheap model. */
  tier?: Tier;
  /** Where the definition came from. Built-ins ship with the package; user/project files override them; "inline" roles are defined per call by the lead. */
  source: "builtin" | "user" | "project" | "inline";
  filePath: string;
}

export interface BudgetLimit {
  /** USD (from provider-reported cost). */
  usd?: number;
  /** Total tokens (input + output; cache reads/writes excluded). */
  tokens?: number;
  /** Worker turns (per-task only: attempts × turns). */
  turns?: number;
  /** Wall-clock seconds. */
  wallSec?: number;
}

export interface DelegateConfig {
  /** Minutes without any worker activity before a delegate run fails with idle-timeout (0 disables). */
  idleTimeoutMin: number;
  /** Hard wall-clock timeout for background delegate runs in minutes (0 disables). */
  asyncTimeoutMin: number;
  /** Hard wall-clock timeout for synchronous delegate calls in minutes (0 disables). */
  syncTimeoutMin: number;
  /** Max delegate nesting depth in children (1 = children cannot delegate; default 2). */
  maxDepth: number;
  /** Background notification policy: "skip" suppresses it when the lead already read out.md, "always" always notifies. */
  notifyIfRead: "skip" | "always";
  /** Optional shortcut that opens the delegate fleet view; empty = none. */
  fleetShortcut: string;
  contextTools: string[];
}

export interface SwarmConfig {
  /** Max parallel child pi processes. Hard-capped at 16. */
  maxConcurrency: number;
  /** swarm_delegate behaviour: timeouts, nesting depth, notifications, fleet shortcut. */
  delegate: DelegateConfig;
  /** Stop launching/abort workers once total cost reaches this many USD. Alias of budget.usd. */
  budgetUsd?: number;
  /** Run-level budget, persisted across sessions in .pi/swarm/ledger.jsonl. Checked before every worker launch.
   * turns/wallSec are enforced too: turns via the ledger, wallSec blocks new launches once elapsed. */
  budget?: BudgetLimit;
  /** Per-team-task budget; exceeding it fails the task (not the whole run). */
  perTask?: BudgetLimit;
  /** Idle-resident wake control: max wake turns per teammate per run, min seconds between wakes. */
  wake?: { maxPerMate?: number; cooldownSec?: number };
  /** Resident hygiene (N-2): recycle long-lived workers to prevent unbounded context growth. */
  resident?: { maxTasks?: number; maxTokens?: number; recycleOn?: "tasks" | "tokens" | "both" };
  /** Review gate policy: "strict" (default) fails a task when the reviewer gives no verdict or cannot run; "advisory" only annotates. */
  reviewPolicy?: "strict" | "advisory";
  /** Give the reviewer `bash` in addition to read-only tools (default false: reviewer is forced read-only). */
  reviewerBash?: boolean;
  /** Glob patterns exempt from file-ownership scope checks (e.g. generated lock files). */
  scopeAllow?: string[];
  /** Merge queue behaviour after a rejected/conflicting branch: "stop" (default) halts, "skip" continues with the rest. */
  mergePolicy?: "stop" | "skip";
  /** Run each team task / opted-in delegate task in its own git worktree. */
  worktrees: boolean;
  /** Shell commands that must all exit 0 before a team task counts as done. */
  gates: string[];
  /** Shell commands run before each team task implementation (after planning). */
  preHooks?: string[];
  /** Shell commands run after a team task completes (before commit/review). */
  postHooks?: string[];
  /** Attempts per team task (1 = no retry after a failed gate). */
  maxAttempts: number;
  /** Optional model tiers: use "provider/model" strings accepted by `pi --model`. */
  models: { lead?: string; worker?: string; cheap?: string };
  /** Default tool allowlist for children when the agent definition has none. */
  workerTools?: string[];
  /**
   * When true (default) the built-in agents and global user agents are NOT usable: they are only examples.
   * The lead must define the roles a project needs (swarm_agent -> <project>/.pi/agents/*.md, or an inline
   * role on swarm_delegate). Set false in swarm.json to allow built-ins / global agents directly.
   */
  customRolesOnly: boolean;
  /** Agent name that independently reviews each team task's diff before it counts as done. */
  reviewer?: string;
  /**
   * RT-16: environment variables passed to worker processes. By default children get only a
   * safe subset of the lead's env (PATH/HOME/TERM/XDG_…/LANG/LC_…/PI_…/proxy+cert vars and
   * provider keys ending in "_API_KEY") — unrelated secrets are NOT inherited.
   * `allow` adds exact names or prefix globs (e.g. "AWS_*"), `deny` removes from the defaults.
   */
  workerEnv?: { allow?: string[]; deny?: string[] };
  /** Worker activity monitor / stall watchdog. Missing keys fall back to DEFAULT_MONITOR. */
  monitor?: Partial<MonitorConfig>;
  /** Open one tmux window per worker (live log) plus a monitor window. Off by default. */
  tmux?: TmuxConfig;
}
