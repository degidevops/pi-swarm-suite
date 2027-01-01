/**
 * Delegate run registry + on-disk artifacts (ACP-parity for swarm_delegate).
 *
 * Every swarm_delegate call gets a runId and a directory under `.pi/swarm/delegate/<runId>/`:
 *   session*.jsonl  — pi sessions (kept for `resumeFrom`)
 *   out.md          — final per-task output + footer (cost, tokens, branches)
 *   activity.jsonl  — { ts, type: "tool"|"output"|"thinking"|"event", ... } records
 *   status.json     — { runId, status, startedAt, endedAt, results, artifacts, request, ... }
 *
 * State machine: queued -> running -> ok | failed | cancelled.
 * The in-process registry (Map) is the source of truth for a live session; listDelegateRuns()
 * also reads status.json files so `/swarm fleet` can show runs from earlier sessions.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { newRunId } from "./worklog.ts";
import { formatUsd } from "./util.ts";
import type { Usage } from "../types.ts";

export type DelegateRunStatus = "queued" | "running" | "ok" | "failed" | "cancelled";
export type DelegateFailureReason = "timeout" | "idle-timeout";

export interface DelegateArtifacts {
  dir: string;
  out: string;
  activity: string;
  status: string;
  session: string[];
}

export interface DelegateTaskRequest {
  task: string;
  agent?: string;
  role?: string;
  tools?: string[];
  model?: string;
  worktree?: boolean;
}

export interface DelegateRunRequest {
  tasks: DelegateTaskRequest[];
  chain?: boolean;
  timeoutMinutes?: number;
  thinkingLevel?: string;
  cwd?: string;
  showThinking?: boolean;
  resumedFrom?: string;
}

export interface DelegateTaskResult {
  label: string;
  status: "ok" | "failed" | "aborted" | "skipped";
  branch?: string;
  /** Truncated copy of the task output (the full text lives in out.md). */
  output?: string;
  error?: string;
  usage?: Usage;
}

export interface DelegateRunStatusFile {
  runId: string;
  status: DelegateRunStatus;
  startedAt: number;
  endedAt?: number;
  reason?: DelegateFailureReason;
  error?: string;
  request?: DelegateRunRequest;
  results: DelegateTaskResult[];
  artifacts: DelegateArtifacts;
  cost?: number;
  tokens?: { input: number; output: number };
}

export interface DelegateRunSummary {
  runId: string;
  status: DelegateRunStatus;
  text: string;
  cost: number;
  tokens: { input: number; output: number };
  artifacts: DelegateArtifacts;
  results: DelegateTaskResult[];
  reason?: DelegateFailureReason;
  error?: string;
  startedAt: number;
  endedAt?: number;
}

export interface DelegateRun {
  runId: string;
  cwd: string;
  dir: string;
  artifacts: DelegateArtifacts;
  controller: AbortController;
  status: DelegateRunStatus;
  reason?: DelegateFailureReason;
  error?: string;
  request: DelegateRunRequest;
  startedAt: number;
  endedAt?: number;
  /** Last worker activity (any event/stderr chunk); drives the idle watchdog. */
  lastActivityAt: number;
  results: DelegateTaskResult[];
  summary?: DelegateRunSummary;
  /** The notification for this run was delivered to the lead (wait returns a dedupe notice). */
  notified: boolean;
  /** The lead already saw the result (read out.md after the run or called wait) => suppress notification. */
  consumed: boolean;
  readAt?: number;
  settled: Promise<DelegateRunSummary>;
  resolveSettled: (s: DelegateRunSummary) => void;
}

const runs = new Map<string, DelegateRun>();
let seq = 0;

export function delegateArtifactsLine(a: DelegateArtifacts): string {
  return `Artifacts: out=${a.out} · activity=${a.activity} · status=${a.status}`;
}

/** Session files of an earlier run (read from disk; used by resumeFrom). */
export function listDelegateRunSessions(cwd: string, runId: string): string[] {
  if (!safeRunId(runId)) return [];
  return listSessionFiles(delegateRunDir(cwd, runId));
}

export function delegateRoot(cwd: string): string {
  return path.join(cwd, ".pi", "swarm", "delegate");
}

export function delegateRunDir(cwd: string, runId: string): string {
  return path.join(delegateRoot(cwd), runId);
}

function safeRunId(runId: string): boolean {
  return !!runId && runId === path.basename(runId) && !runId.includes("..") && !runId.includes("/") && !runId.includes("\\");
}

function listSessionFiles(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^session(?:-[1-9]\d*)?\.jsonl$/.test(entry.name))
      .map((entry) => path.join(dir, entry.name))
      .sort();
  } catch {
    return [];
  }
}

function artifactsFor(cwd: string, runId: string): DelegateArtifacts {
  const dir = delegateRunDir(cwd, runId);
  return {
    dir,
    out: path.join(dir, "out.md"),
    activity: path.join(dir, "activity.jsonl"),
    status: path.join(dir, "status.json"),
    session: listSessionFiles(dir),
  };
}

function writeAtomic(file: string, content: string): void {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

export function writeDelegateStatus(run: DelegateRun): void {
  run.artifacts = artifactsFor(run.cwd, run.runId);
  const sf: DelegateRunStatusFile = {
    runId: run.runId,
    status: run.status,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    reason: run.reason,
    error: run.error,
    request: run.request,
    results: run.results,
    artifacts: run.artifacts,
    cost: run.summary?.cost,
    tokens: run.summary?.tokens,
  };
  try {
    writeAtomic(run.artifacts.status, JSON.stringify(sf, null, 2));
  } catch {
    /* best-effort: the run itself must never fail because of an artifact write */
  }
}

/** Create a run directory + registry entry. Status starts as "queued". */
export function beginDelegateRun(cwd: string, request: DelegateRunRequest): DelegateRun {
  const runId = `del-${newRunId()}-${++seq}`;
  const dir = delegateRunDir(cwd, runId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "activity.jsonl"), "");
  let resolveSettled!: (s: DelegateRunSummary) => void;
  const settled = new Promise<DelegateRunSummary>((res) => {
    resolveSettled = res;
  });
  const run: DelegateRun = {
    runId,
    cwd,
    dir,
    artifacts: artifactsFor(cwd, runId),
    controller: new AbortController(),
    status: "queued",
    request,
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
    results: [],
    notified: false,
    consumed: false,
    settled,
    resolveSettled,
  };
  runs.set(runId, run);
  writeDelegateStatus(run);
  pruneDelegateRuns(cwd, runId);
  return run;
}

export function getDelegateRun(runId: string): DelegateRun | undefined {
  return runs.get(runId);
}

export function setDelegateRunRunning(run: DelegateRun): void {
  if (run.status !== "queued") return;
  run.status = "running";
  run.lastActivityAt = Date.now();
  writeDelegateStatus(run);
}

/** Touch the activity clock (events, stderr, progress). */
export function touchDelegateRun(run: DelegateRun): void {
  run.lastActivityAt = Date.now();
}

export function recordDelegateActivity(run: DelegateRun, entry: Record<string, unknown>): void {
  run.lastActivityAt = Date.now();
  try {
    fs.appendFileSync(run.artifacts.activity, `${JSON.stringify({ ts: Date.now(), ...entry })}\n`);
  } catch {
    /* best-effort */
  }
}

export interface DelegateFinishInput {
  status: DelegateRunStatus;
  reason?: DelegateFailureReason;
  error?: string;
  results: DelegateTaskResult[];
  text: string;
  cost: number;
  tokens: { input: number; output: number };
}

/** Finish a run: write out.md + status.json, resolve `settled`, return the summary (idempotent). */
export function finishDelegateRun(run: DelegateRun, input: DelegateFinishInput): DelegateRunSummary {
  if (run.summary) return run.summary;
  run.status = input.status;
  run.reason = input.reason;
  run.error = input.error;
  run.results = input.results;
  run.endedAt = Date.now();
  const summary: DelegateRunSummary = {
    runId: run.runId,
    status: input.status,
    text: input.text,
    cost: input.cost,
    tokens: input.tokens,
    artifacts: run.artifacts,
    results: input.results,
    reason: input.reason,
    error: input.error,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
  };
  run.summary = summary;
  try {
    writeAtomic(run.artifacts.out, input.text);
  } catch {
    /* best-effort */
  }
  writeDelegateStatus(run);
  run.resolveSettled(summary);
  return summary;
}

/** Read a status.json written by this or an earlier session. */
export function loadDelegateStatus(cwd: string, runId: string): DelegateRunStatusFile | undefined {
  if (!safeRunId(runId)) return undefined;
  try {
    const artifacts = artifactsFor(cwd, runId);
    if (!fs.lstatSync(artifacts.status).isFile()) return undefined;
    const raw: unknown = JSON.parse(fs.readFileSync(artifacts.status, "utf-8"));
    if (typeof raw !== "object" || raw === null || !("runId" in raw) || raw.runId !== runId) return undefined;
    return { ...(raw as DelegateRunStatusFile), artifacts };
  } catch {
    return undefined;
  }
}

export interface DelegateRunListEntry {
  runId: string;
  status: DelegateRunStatus;
  startedAt: number;
  endedAt?: number;
  taskCount: number;
  cost: number;
  reason?: string;
  out: string;
  inProcess: boolean;
}

/** In-process registry merged with status.json files on disk (newest first). */
export function listDelegateRuns(cwd: string): DelegateRunListEntry[] {
  const byId = new Map<string, DelegateRunListEntry>();
  const root = delegateRoot(cwd);
  try {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const sf = loadDelegateStatus(cwd, e.name);
      if (!sf) continue;
      byId.set(sf.runId, {
        runId: sf.runId,
        status: sf.status,
        startedAt: sf.startedAt,
        endedAt: sf.endedAt,
        taskCount: sf.request?.tasks?.length ?? sf.results?.length ?? 0,
        cost: sf.cost ?? 0,
        reason: sf.reason ?? sf.error,
        out: sf.artifacts?.out ?? path.join(root, e.name, "out.md"),
        inProcess: false,
      });
    }
  } catch {
    /* no delegate directory yet */
  }
  for (const r of runs.values()) {
    if (path.resolve(r.cwd) !== path.resolve(cwd)) continue;
    byId.set(r.runId, {
      runId: r.runId,
      status: r.status,
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      taskCount: r.request.tasks?.length ?? r.results.length,
      cost: r.summary?.cost ?? 0,
      reason: r.reason ?? r.error,
      out: r.artifacts.out,
      inProcess: true,
    });
  }
  return [...byId.values()].sort((a, b) => b.startedAt - a.startedAt);
}

export function formatFleet(entries: DelegateRunListEntry[]): string {
  if (!entries.length) return "swarm: delegate fleet\nNo delegate runs yet in this project (.pi/swarm/delegate/).";
  return [
    "delegate fleet (newest first) — /swarm fleet show <runId> · /swarm fleet cancel <runId>",
    ...entries.map(
      (e) =>
        `${e.runId}  [${e.status}]${e.reason ? ` (${e.reason})` : ""}  ${e.taskCount} task(s) · ${formatUsd(e.cost)}${e.inProcess ? " · live" : ""}\n    ${e.out}`,
    ),
  ].join("\n");
}

/** Cancel a run known to this session. Returns undefined when the runId is unknown in-process. */
export function cancelDelegateRun(runId: string): { ok: boolean; already: boolean; status: DelegateRunStatus } | undefined {
  const run = runs.get(runId);
  if (!run) return undefined;
  if (run.summary) return { ok: true, already: true, status: run.status };
  run.controller.abort("cancelled");
  return { ok: true, already: false, status: run.status };
}

export function markDelegateNotified(runId: string): void {
  const run = runs.get(runId);
  if (run) run.notified = true;
}

const readAtByPath = new Map<string, number>();

/** Record that the lead's `read` tool touched a file; suppresses the notification when it is out.md. */
export function markDelegateRead(filePath: string): void {
  const abs = path.resolve(filePath);
  const now = Date.now();
  readAtByPath.set(abs, now);
  for (const run of runs.values()) {
    if (path.resolve(run.artifacts.out) === abs && run.endedAt !== undefined) {
      run.readAt = now;
      if (now >= run.endedAt) run.consumed = true;
    }
  }
}

export function delegateOutReadAt(filePath: string): number | undefined {
  return readAtByPath.get(path.resolve(filePath));
}

/** Keep the newest `keep` delegate run directories (never the current one). Best-effort. */
export function pruneDelegateRuns(cwd: string, currentRunId: string, keep = 20): void {
  try {
    const dir = delegateRoot(cwd);
    if (!fs.existsSync(dir)) return;
    const names = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== currentRunId)
      .map((e) => e.name)
      .sort();
    for (const name of names.slice(0, Math.max(0, names.length - (keep - 1)))) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}
