import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { BudgetLimit, DelegateConfig, SwarmConfig } from "../types.ts";
import type { MonitorConfig } from "./monitor.ts";

export const HARD_MAX_CONCURRENCY = 16;

export const DEFAULT_CONFIG: SwarmConfig = {
  maxConcurrency: 4,
  worktrees: true,
  gates: [],
  maxAttempts: 2,
  models: {},
  customRolesOnly: true,
  reviewPolicy: "strict",
  mergePolicy: "stop",
  delegate: {
    idleTimeoutMin: 5,
    asyncTimeoutMin: 30,
    syncTimeoutMin: 5,
    maxDepth: 2,
    notifyIfRead: "skip",
    fleetShortcut: "",
    contextTools: ["compress", "decompress", "search_context", "acp_status", "acp_cache", "acp_read_original_image"],
  },
  // N-3: idle residents may be woken for mail at most maxPerMate times per run,
  // and never more often than cooldownSec seconds apart.
  wake: { maxPerMate: 6, cooldownSec: 30 },
  // N-2: resident hygiene is OFF by default (no `resident` key = no thresholds = never recycle);
  // users opt in via swarm.json, e.g. { "resident": { "maxTasks": 25, "maxTokens": 1000000, "recycleOn": "both" } }.
};

function parseBudget(raw: unknown, prefix: string, warnings: string[]): BudgetLimit | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    warnings.push(`${prefix} must be an object { usd?, tokens?, turns?, wallSec? }`);
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  const out: BudgetLimit = {};
  if (r.usd !== undefined && r.usd !== null && r.usd !== 0) {
    if (typeof r.usd === "number" && r.usd > 0) out.usd = r.usd;
    else warnings.push(`${prefix}.usd must be a positive number`);
  }
  if (r.tokens !== undefined && r.tokens !== null && r.tokens !== 0) {
    if (typeof r.tokens === "number" && r.tokens > 0) out.tokens = Math.floor(r.tokens);
    else warnings.push(`${prefix}.tokens must be a positive number`);
  }
  if (r.turns !== undefined && r.turns !== null && r.turns !== 0) {
    if (typeof r.turns === "number" && r.turns > 0) out.turns = Math.floor(r.turns);
    else warnings.push(`${prefix}.turns must be a positive number`);
  }
  if (r.wallSec !== undefined && r.wallSec !== null && r.wallSec !== 0) {
    if (typeof r.wallSec === "number" && r.wallSec > 0) out.wallSec = Math.floor(r.wallSec);
    else warnings.push(`${prefix}.wallSec must be a positive number`);
  }
  return out.usd !== undefined || out.tokens !== undefined || out.turns !== undefined || out.wallSec !== undefined ? out : undefined;
}

/** Validate the `delegate` block of swarm.json. Never throws; reports problems as warnings. */
export function parseDelegateConfig(raw: unknown): { config: Partial<DelegateConfig>; warnings: string[] } {
  const warnings: string[] = [];
  const config: Partial<DelegateConfig> = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { config, warnings: ["delegate must be an object { idleTimeoutMin?, asyncTimeoutMin?, syncTimeoutMin?, maxDepth?, notifyIfRead?, fleetShortcut?, contextTools? }"] };
  }
  const r = raw as Record<string, unknown>;
  for (const k of ["idleTimeoutMin", "asyncTimeoutMin", "syncTimeoutMin"] as const) {
    if (r[k] === undefined) continue;
    if (typeof r[k] === "number" && Number.isFinite(r[k] as number) && (r[k] as number) >= 0) config[k] = r[k] as number;
    else warnings.push(`delegate.${k} must be a number >= 0 (0 disables)`);
  }
  if (r.maxDepth !== undefined) {
    if (typeof r.maxDepth === "number" && Number.isFinite(r.maxDepth) && r.maxDepth >= 1) config.maxDepth = Math.min(Math.floor(r.maxDepth), 8);
    else warnings.push("delegate.maxDepth must be a number >= 1");
  }
  if (r.notifyIfRead !== undefined) {
    if (r.notifyIfRead === "skip" || r.notifyIfRead === "always") config.notifyIfRead = r.notifyIfRead;
    else warnings.push('delegate.notifyIfRead must be "skip" or "always"');
  }
  if (r.fleetShortcut !== undefined) {
    if (typeof r.fleetShortcut === "string") config.fleetShortcut = r.fleetShortcut.trim();
    else warnings.push("delegate.fleetShortcut must be a string");
  }
  if (r.contextTools !== undefined) {
    if (Array.isArray(r.contextTools) && r.contextTools.every((t): t is string => typeof t === "string" && /^[a-zA-Z0-9_-]+$/.test(t))) {
      config.contextTools = [...new Set(r.contextTools)];
    } else warnings.push("delegate.contextTools must be an array of tool names");
  }
  return { config, warnings };
}

/** Validate untrusted JSON into a partial config. Never throws; reports problems as warnings. */
export function parseConfig(raw: unknown): { config: Partial<SwarmConfig>; warnings: string[] } {
  const warnings: string[] = [];
  const config: Partial<SwarmConfig> = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { config, warnings: ["config must be a JSON object"] };
  }
  const r = raw as Record<string, unknown>;

  if (r.maxConcurrency !== undefined) {
    if (typeof r.maxConcurrency === "number" && Number.isFinite(r.maxConcurrency) && r.maxConcurrency >= 1) {
      config.maxConcurrency = Math.min(Math.floor(r.maxConcurrency), HARD_MAX_CONCURRENCY);
    } else warnings.push("maxConcurrency must be a number >= 1");
  }
  // 0 or null = explicitly unlimited; the key is kept (as undefined) so a project file can lift a global cap.
  if (r.budgetUsd === 0 || r.budgetUsd === null) config.budgetUsd = undefined;
  else if (r.budgetUsd !== undefined) {
    if (typeof r.budgetUsd === "number" && r.budgetUsd > 0) config.budgetUsd = r.budgetUsd;
    else warnings.push("budgetUsd must be a positive number");
  }
  if (r.budget === null) config.budget = undefined;
  else if (r.budget !== undefined) config.budget = parseBudget(r.budget, "budget", warnings);
  if (r.perTask === null) config.perTask = undefined;
  else if (r.perTask !== undefined) config.perTask = parseBudget(r.perTask, "perTask", warnings);
  if (r.wake !== undefined) {
    if (typeof r.wake === "object" && r.wake !== null && !Array.isArray(r.wake)) {
      const w = r.wake as Record<string, unknown>;
      const out: { maxPerMate?: number; cooldownSec?: number } = {};
      if (w.maxPerMate !== undefined) {
        if (typeof w.maxPerMate === "number" && w.maxPerMate >= 0) out.maxPerMate = Math.floor(w.maxPerMate);
        else warnings.push("wake.maxPerMate must be a number >= 0");
      }
      if (w.cooldownSec !== undefined) {
        if (typeof w.cooldownSec === "number" && w.cooldownSec >= 0) out.cooldownSec = w.cooldownSec;
        else warnings.push("wake.cooldownSec must be a number >= 0");
      }
      if (out.maxPerMate !== undefined || out.cooldownSec !== undefined) config.wake = out;
    } else warnings.push("wake must be an object { maxPerMate?, cooldownSec? }");
  }
  if (r.delegate !== undefined) {
    const parsed = parseDelegateConfig(r.delegate);
    warnings.push(...parsed.warnings);
    if (Object.keys(parsed.config).length) config.delegate = { ...DEFAULT_CONFIG.delegate, ...parsed.config };
  }
  if (r.resident !== undefined) {
    if (typeof r.resident === "object" && r.resident !== null && !Array.isArray(r.resident)) {
      const res = r.resident as Record<string, unknown>;
      const out: { maxTasks?: number; maxTokens?: number; recycleOn?: "tasks" | "tokens" | "both" } = {};
      if (res.maxTasks !== undefined) {
        if (typeof res.maxTasks === "number" && res.maxTasks >= 0) out.maxTasks = Math.floor(res.maxTasks);
        else warnings.push("resident.maxTasks must be a number >= 0");
      }
      if (res.maxTokens !== undefined) {
        if (typeof res.maxTokens === "number" && res.maxTokens >= 0) out.maxTokens = Math.floor(res.maxTokens);
        else warnings.push("resident.maxTokens must be a number >= 0");
      }
      if (res.recycleOn !== undefined) {
        if (res.recycleOn === "tasks" || res.recycleOn === "tokens" || res.recycleOn === "both") out.recycleOn = res.recycleOn;
        else warnings.push('resident.recycleOn must be "tasks", "tokens", or "both"');
      }
      if (out.maxTasks !== undefined || out.maxTokens !== undefined || out.recycleOn !== undefined) config.resident = out;
    } else warnings.push("resident must be an object { maxTasks?, maxTokens?, recycleOn? }");
  }
  if (r.reviewPolicy !== undefined) {
    if (r.reviewPolicy === "strict" || r.reviewPolicy === "advisory") config.reviewPolicy = r.reviewPolicy;
    else warnings.push('reviewPolicy must be "strict" or "advisory"');
  }
  if (r.reviewerBash !== undefined) {
    if (typeof r.reviewerBash === "boolean") config.reviewerBash = r.reviewerBash;
    else warnings.push("reviewerBash must be a boolean");
  }
  if (r.scopeAllow !== undefined) {
    if (Array.isArray(r.scopeAllow) && r.scopeAllow.every((g) => typeof g === "string")) config.scopeAllow = r.scopeAllow as string[];
    else warnings.push("scopeAllow must be an array of glob strings");
  }
  if (r.mergePolicy !== undefined) {
    if (r.mergePolicy === "stop" || r.mergePolicy === "skip") config.mergePolicy = r.mergePolicy;
    else warnings.push('mergePolicy must be "stop" or "skip"');
  }
  if (r.worktrees !== undefined) {
    if (typeof r.worktrees === "boolean") config.worktrees = r.worktrees;
    else warnings.push("worktrees must be a boolean");
  }
  if (r.gates !== undefined) {
    if (Array.isArray(r.gates) && r.gates.every((g) => typeof g === "string" && g.trim())) config.gates = r.gates as string[];
    else warnings.push("gates must be an array of non-empty shell command strings");
  }
  if (r.preHooks !== undefined) {
    if (Array.isArray(r.preHooks) && r.preHooks.every((h) => typeof h === "string" && h.trim())) config.preHooks = r.preHooks as string[];
    else warnings.push("preHooks must be an array of non-empty shell command strings");
  }
  if (r.postHooks !== undefined) {
    if (Array.isArray(r.postHooks) && r.postHooks.every((h) => typeof h === "string" && h.trim())) config.postHooks = r.postHooks as string[];
    else warnings.push("postHooks must be an array of non-empty shell command strings");
  }
  if (r.maxAttempts !== undefined) {
    if (typeof r.maxAttempts === "number" && r.maxAttempts >= 1) config.maxAttempts = Math.min(Math.floor(r.maxAttempts), 5);
    else warnings.push("maxAttempts must be a number >= 1");
  }
  if (r.models !== undefined) {
    if (typeof r.models === "object" && r.models !== null && !Array.isArray(r.models)) {
      const m = r.models as Record<string, unknown>;
      const out: SwarmConfig["models"] = {};
      for (const k of ["lead", "worker", "cheap"] as const) {
        if (m[k] === undefined) continue;
        if (typeof m[k] === "string") out[k] = m[k] as string;
        else warnings.push(`models.${k} must be a string`);
      }
      config.models = out;
    } else warnings.push("models must be an object");
  }
  if (r.workerTools !== undefined) {
    if (Array.isArray(r.workerTools) && r.workerTools.every((t) => typeof t === "string")) config.workerTools = r.workerTools as string[];
    else warnings.push("workerTools must be an array of strings");
  }
  if (r.monitor !== undefined) {
    if (typeof r.monitor === "object" && r.monitor !== null && !Array.isArray(r.monitor)) {
      const m = r.monitor as Record<string, unknown>;
      const out: Partial<MonitorConfig> = {};
      // seconds-valued numbers: >= 0 (0 disables); fractional values are allowed (tests use sub-second timings)
      for (const k of ["idleWarnSec", "idleKillSec", "maxWorkerSec"] as const) {
        if (m[k] === undefined) continue;
        if (typeof m[k] === "number" && Number.isFinite(m[k] as number) && (m[k] as number) >= 0) out[k] = m[k] as number;
        else warnings.push(`monitor.${k} must be a number >= 0 (0 disables)`);
      }
      if (m.slowPhaseFactor !== undefined) {
        if (typeof m.slowPhaseFactor === "number" && m.slowPhaseFactor >= 1) out.slowPhaseFactor = Math.min(m.slowPhaseFactor, 20);
        else warnings.push("monitor.slowPhaseFactor must be a number >= 1");
      }
      if (m.maxRepeats !== undefined) {
        // H-2: consecutive identical tool errors before a worker is killed (0 disables).
        if (typeof m.maxRepeats === "number" && Number.isFinite(m.maxRepeats) && m.maxRepeats >= 0) out.maxRepeats = Math.floor(m.maxRepeats);
        else warnings.push("monitor.maxRepeats must be a number >= 0 (0 disables)");
      }
      if (m.tickMs !== undefined) {
        if (typeof m.tickMs === "number" && m.tickMs >= 20) out.tickMs = Math.floor(m.tickMs);
        else warnings.push("monitor.tickMs must be a number >= 20");
      }
      for (const k of ["probe", "nudge"] as const) {
        if (m[k] === undefined) continue;
        if (typeof m[k] === "boolean") out[k] = m[k] as boolean;
        else warnings.push(`monitor.${k} must be a boolean`);
      }
      if (out.idleWarnSec && out.idleKillSec && out.idleKillSec <= out.idleWarnSec) {
        warnings.push("monitor.idleKillSec should be larger than idleWarnSec");
      }
      config.monitor = out;
    } else warnings.push("monitor must be an object");
  }
  if (r.tmux !== undefined) {
    if (typeof r.tmux === "boolean") config.tmux = { enabled: r.tmux };
    else if (typeof r.tmux === "object" && r.tmux !== null && !Array.isArray(r.tmux)) {
      const t = r.tmux as Record<string, unknown>;
      if (t.enabled !== undefined && typeof t.enabled !== "boolean") warnings.push("tmux.enabled must be a boolean");
      if (t.session !== undefined && typeof t.session !== "string") warnings.push("tmux.session must be a string");
      if (t.layout !== undefined && t.layout !== "windows" && t.layout !== "tiled") warnings.push('tmux.layout must be "windows" or "tiled"');
      config.tmux = {
        enabled: t.enabled === true,
        session: typeof t.session === "string" && t.session.trim() ? t.session.trim() : undefined,
        layout: t.layout === "tiled" ? "tiled" : "windows",
      };
    } else warnings.push("tmux must be a boolean or an object { enabled, session, layout }");
  }
  if (r.customRolesOnly !== undefined) {
    if (typeof r.customRolesOnly === "boolean") config.customRolesOnly = r.customRolesOnly;
    else warnings.push("customRolesOnly must be a boolean");
  }
  if (r.reviewer !== undefined) {
    if (typeof r.reviewer === "string" && r.reviewer.trim()) config.reviewer = r.reviewer.trim();
    else warnings.push("reviewer must be an agent name string");
  }
  if (r.workerEnv !== undefined) {
    if (typeof r.workerEnv === "object" && r.workerEnv !== null && !Array.isArray(r.workerEnv)) {
      const w = r.workerEnv as Record<string, unknown>;
      const out: { allow?: string[]; deny?: string[] } = {};
      for (const key of ["allow", "deny"] as const) {
        const v = w[key];
        if (v === undefined) continue;
        if (Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim())) out[key] = v as string[];
        else warnings.push(`workerEnv.${key} must be an array of non-empty strings (trailing * = prefix glob, e.g. "AWS_*")`);
      }
      if (out.allow || out.deny) config.workerEnv = out;
    } else warnings.push("workerEnv must be an object { allow?, deny? }");
  }
  return { config, warnings };
}

function readJson(file: string): { value?: unknown; warning?: string } {
  if (!fs.existsSync(file)) return {};
  try {
    return { value: JSON.parse(fs.readFileSync(file, "utf-8")) };
  } catch (e) {
    return { warning: `${file}: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * Global config (~/.pi/agent/swarm.json) always loads. Project config (<cwd>/.pi/swarm.json)
 * loads ONLY when the project is trusted, because `gates` are shell commands.
 */
export function loadConfig(cwd: string, projectTrusted: boolean): { config: SwarmConfig; warnings: string[] } {
  const warnings: string[] = [];
  let merged: SwarmConfig = { ...DEFAULT_CONFIG, models: {} };
  const sources: string[] = [path.join(getAgentDir(), "swarm.json")];
  const projectFile = path.join(cwd, ".pi", "swarm.json");
  if (projectTrusted) sources.push(projectFile);
  else if (fs.existsSync(projectFile)) warnings.push("project .pi/swarm.json ignored: project is not trusted");

  for (const file of sources) {
    const { value, warning } = readJson(file);
    if (warning) warnings.push(warning);
    if (value === undefined) continue;
    const parsed = parseConfig(value);
    warnings.push(...parsed.warnings.map((w) => `${file}: ${w}`));
    merged = {
      ...merged,
      ...parsed.config,
      models: { ...merged.models, ...(parsed.config.models ?? {}) },
      monitor: { ...(merged.monitor ?? {}), ...(parsed.config.monitor ?? {}) },
      delegate: { ...merged.delegate, ...(parsed.config.delegate ?? {}) },
    };
  }
  return { config: merged, warnings };
}
