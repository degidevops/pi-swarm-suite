import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import swarmSuite from "../src/index.ts";
import { delegateTool, delegateWaitTool, delegateCancelTool } from "../src/modes/delegate.ts";
import {
  delegateRunDir,
  formatFleet,
  getDelegateRun,
  listDelegateRuns,
  loadDelegateStatus,
  markDelegateRead,
  markDelegateNotified,
} from "../src/core/delegate-runs.ts";
import { discoverAgents } from "../src/core/agents.ts";
import { Runtime } from "../src/runtime.ts";
import { DEFAULT_CONFIG, parseDelegateConfig } from "../src/core/config.ts";
import { ctxFor, mkRepo, mkRuntime, readInvocations, text, wait } from "./helpers.ts";

const tui = (cwd: string) => ({ cwd, mode: "tui", hasUI: true }) as never;
const json = (cwd: string) => ({ cwd, mode: "json" }) as never;

async function run(tool: { execute: (...a: never[]) => unknown }, params: unknown, ctx: unknown, signal?: AbortSignal) {
  return (await (tool.execute as (...a: unknown[]) => Promise<{ content: { text?: string }[]; details: Record<string, unknown> }>)(
    "call-1",
    params,
    signal,
    undefined,
    ctx,
  )) as { content: { type: string; text?: string }[]; details: Record<string, unknown> };
}

async function settled(runId: string) {
  const r = getDelegateRun(runId);
  if (!r) throw new Error(`no run ${runId}`);
  return r.settled;
}

describe("delegate context tool config", () => {
  it("accepts a deduplicated allowlist or an empty list to opt out", () => {
    expect(parseDelegateConfig({ contextTools: ["compress", "acp_status", "compress"] })).toEqual({
      config: { contextTools: ["compress", "acp_status"] },
      warnings: [],
    });
    expect(parseDelegateConfig({ contextTools: [] })).toEqual({ config: { contextTools: [] }, warnings: [] });
  });

  it.each(["compress", ["compress,edit"], ["compress", 42], [""]])("rejects invalid tool names in %j", (contextTools) => {
    const parsed = parseDelegateConfig({ contextTools });
    expect(parsed.config.contextTools).toBeUndefined();
    expect(parsed.warnings.join(" ")).toMatch(/contextTools.*array/i);
  });
});

describe("delegate ACP parity: background runs + artifacts", () => {
  it("interactive swarm_delegate returns a runId immediately and writes out.md/activity.jsonl/status.json", async () => {
    const cwd = mkRepo();
    const { rt } = mkRuntime(cwd, {}, [{ name: "dev", description: "d", systemPrompt: "s", source: "user", filePath: "" } as never]);
    const tool = delegateTool(() => rt);
    const r = await run(tool, { tasks: [{ task: "WRITE:a.txt=hi\nwrite a", agent: "dev" }] }, tui(cwd));
    const runId = r.details.runId as string;
    expect(runId).toMatch(/^del-/);
    expect(r.details.async).toBe(true);
    expect(r.details.status).toBe("running");
    expect(text(r)).toContain(`swarm_delegate_wait({ runId: "${runId}" })`);

    const summary = await settled(runId);
    expect(summary.status).toBe("ok");
    const a = summary.artifacts;
    expect(fs.existsSync(a.out)).toBe(true);
    expect(fs.readFileSync(a.out, "utf-8")).toContain("ok [model=");
    expect(fs.existsSync(a.activity)).toBe(true);
    const entries = fs
      .readFileSync(a.activity, "utf-8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    expect(entries.some((e) => e.type === "event" && e.event === "task_start")).toBe(true);
    expect(entries.every((e) => typeof e.ts === "number")).toBe(true);
    const sf = JSON.parse(fs.readFileSync(a.status, "utf-8"));
    expect(sf.runId).toBe(runId);
    expect(sf.status).toBe("ok");
    expect(sf.request.tasks[0].agent).toBe("dev");
    expect(sf.results[0].status).toBe("ok");

    const w = await run(delegateWaitTool(() => rt), { runId }, ctxFor(cwd));
    expect(text(w)).toContain("ok [model=");
    expect(w.details.status).toBe("ok");
  }, 20000);

  it("async:false blocks even in an interactive session; print/json ignore the async default", async () => {
    const cwd = mkRepo();
    const { rt } = mkRuntime(cwd);
    const tool = delegateTool(() => rt);
    const sync = await run(tool, { tasks: [{ task: "hi", role: "You are a helper." }], async: false }, tui(cwd));
    expect(sync.details.async).toBeUndefined();
    expect(sync.details.status).toBe("ok");
    expect(text(sync)).toContain("Artifacts: out=");

    const print = await run(tool, { tasks: [{ task: "hi", role: "You are a helper." }] }, json(cwd));
    expect(print.details.async).toBeUndefined();
    expect(print.details.status).toBe("ok");
  }, 20000);

  it("built-in fallback works for swarm_delegate under customRolesOnly, but unknown roles list the fallbacks", async () => {
    const cwd = mkRepo();
    const { rt } = mkRuntime(cwd, { customRolesOnly: true });
    rt.agents = discoverAgents(cwd, false);
    const tool = delegateTool(() => rt);
    const ok = await run(tool, { tasks: [{ task: "hello", agent: "worker" }] }, ctxFor(cwd));
    expect(ok.details.status).toBe("ok");
    await expect(run(tool, { tasks: [{ task: "hello", agent: "nope" }] }, ctxFor(cwd))).rejects.toThrow(
      /Built-in fallbacks for swarm_delegate: reviewer, researcher, planner, oracle, worker/,
    );
    expect(listDelegateRuns(cwd)).toHaveLength(1);
  }, 20000);

  it("passes --thinking, resolves cwd relative to the session, and rejects invalid values", async () => {
    const cwd = mkRepo();
    fs.mkdirSync(path.join(cwd, "sub"));
    const { rt, logFile } = mkRuntime(cwd);
    const tool = delegateTool(() => rt);
    const r = await run(tool, { tasks: [{ task: "hi", role: "You are a helper." }], thinkingLevel: "high", cwd: "sub" }, ctxFor(cwd));
    expect(r.details.status).toBe("ok");
    const inv = readInvocations(logFile);
    expect(inv.some((i) => i.thinking === "high")).toBe(true);
    expect(inv.some((i) => i.cwd === fs.realpathSync(path.join(cwd, "sub")) || i.cwd === path.join(cwd, "sub"))).toBe(true);
    await expect(run(tool, { tasks: [{ task: "hi" }], thinkingLevel: "turbo" }, ctxFor(cwd))).rejects.toThrow(/thinkingLevel must be one of/);
    await expect(run(tool, { tasks: [{ task: "hi" }], cwd: "missing-dir" }, ctxFor(cwd))).rejects.toThrow(/is not an existing directory/);
    await expect(run(tool, { tasks: [] }, ctxFor(cwd))).rejects.toThrow(/requires a non-empty "tasks" array/);
    await expect(run(tool, { task: "guidance" }, ctxFor(cwd))).rejects.toThrow(/only valid together with "resumeFrom"/);
    await expect(run(tool, { tasks: [{ task: "  " }] }, ctxFor(cwd))).rejects.toThrow(/tasks\[0\]\.task is empty or missing/);
  }, 20000);
});

describe("delegate ACP parity: nesting", () => {
  it("limits a nested task to the calling worker's active tools", async () => {
    const cwd = mkRepo();
    const { rt, logFile } = mkRuntime(cwd);
    rt.childToolLimit = () => ["read", "swarm_delegate"];
    await run(delegateTool(() => rt), { tasks: [{ task: "Inspect the project", role: "Read-only", tools: ["read", "grep"] }] }, ctxFor(cwd));
    const tools = readInvocations(logFile)[0]?.tools;
    expect(tools).toContain("read");
    expect(tools).not.toContain("grep");
  }, 20000);

  it("passes active context-management tools through to workers without widening to other tools", async () => {
    const cwd = mkRepo();
    const { rt, logFile } = mkRuntime(cwd);
    rt.childToolLimit = () => ["read", "compress", "decompress", "search_context", "acp_status", "acp_delegate"];
    await run(delegateTool(() => rt), { tasks: [{ task: "Inspect the project", role: "Read-only", tools: ["read"] }] }, ctxFor(cwd));
    const tools = readInvocations(logFile)[0]?.tools?.split(",") ?? [];
    expect(tools.sort()).toEqual(["acp_status", "compress", "decompress", "read", "search_context"]);
  }, 20000);

  it("does not add context tools when the configured list is empty", async () => {
    const cwd = mkRepo();
    const { rt, logFile } = mkRuntime(cwd, { delegate: { ...DEFAULT_CONFIG.delegate, contextTools: [] } });
    rt.childToolLimit = () => ["read", "compress", "acp_delegate"];
    await run(delegateTool(() => rt), { tasks: [{ task: "Inspect the project", role: "Read-only", tools: ["read"] }] }, ctxFor(cwd));
    expect(readInvocations(logFile)[0]?.tools).toBe("read");
  }, 20000);

  it("preserves an explicit no-tools delegate task", async () => {
    const cwd = mkRepo();
    const { rt, logFile } = mkRuntime(cwd);
    rt.childToolLimit = () => ["read", "compress"];
    await run(delegateTool(() => rt), { tasks: [{ task: "Analyze the supplied text", role: "No tools", tools: [] }] }, ctxFor(cwd));
    const inv = readInvocations(logFile)[0];
    expect(inv?.tools).toBeUndefined();
    expect(inv?.argv).toContain("--no-tools");
  }, 20000);

  it("depth-1 delegate children get the extension + delegate tools, depth-2 children do not", async () => {
    const cwd = mkRepo();
    const { rt, logFile } = mkRuntime(cwd);
    await run(delegateTool(() => rt), { tasks: [{ task: "hi", role: "You are a helper.", tools: ["read"] }] }, ctxFor(cwd));
    const inv = readInvocations(logFile)[0]!;
    expect(inv.ext).toBeTruthy();
    expect(inv.tools?.split(",")).toEqual(expect.arrayContaining(["read", "swarm_delegate", "swarm_delegate_wait", "swarm_delegate_cancel"]));

    // A runtime already at depth 1 spawns depth-2 children: maxDepth 2 → no extension, no delegate tools.
    const log2 = path.join(cwd, "inv2.jsonl");
    process.env.PI_FAKE_LOG = log2;
    const childRt = new Runtime(cwd, { ...DEFAULT_CONFIG, models: {}, customRolesOnly: false }, true, 1);
    childRt.agents = new Map();
    childRt.extPath = "/fake/ext/index.ts";
    await run(delegateTool(() => childRt), { tasks: [{ task: "hi", role: "You are a helper.", tools: ["read"] }] }, ctxFor(cwd));
    const inv2 = readInvocations(log2)[0]!;
    expect(inv2.ext).toBeUndefined();
    expect(inv2.tools).not.toContain("swarm_delegate");
  }, 20000);

  it("maxDepth 1 disables nesting: delegate children get no extension and no delegate tools", async () => {
    const cwd = mkRepo();
    const { rt, logFile } = mkRuntime(cwd, { delegate: { ...DEFAULT_CONFIG.delegate, maxDepth: 1 } });
    await run(delegateTool(() => rt), { tasks: [{ task: "hi", role: "You are a helper.", tools: ["read"] }] }, ctxFor(cwd));
    const inv = readInvocations(logFile)[0]!;
    expect(inv.ext).toBeUndefined();
    expect(inv.tools).not.toContain("swarm_delegate");
  }, 20000);
});

describe("delegate ACP parity: wait, cancel, timeouts", () => {
  it("wait returns a timeout notice while the run is still going, then cancel stops it", async () => {
    const cwd = mkRepo();
    const { rt } = mkRuntime(cwd);
    const tool = delegateTool(() => rt);
    const r = await run(tool, { tasks: [{ task: "SLEEP:5000", role: "You are a helper." }] }, tui(cwd));
    const runId = r.details.runId as string;
    const w = await run(delegateWaitTool(() => rt), { runId, timeoutSec: 1 }, ctxFor(cwd));
    expect(w.details.timedOut).toBe(true);
    expect(text(w)).toContain("still running");

    const c = await run(delegateCancelTool(() => rt), { runId }, ctxFor(cwd));
    expect(text(c)).toContain(`Cancelled run ${runId}`);
    const summary = await settled(runId);
    expect(summary.status).toBe("cancelled");
    const sf = loadDelegateStatus(cwd, runId)!;
    expect(sf.status).toBe("cancelled");
    expect(sf.endedAt).toBeGreaterThan(0);
  }, 20000);

  it("hard timeout marks the run failed with reason timeout", async () => {
    const cwd = mkRepo();
    const { rt } = mkRuntime(cwd);
    const tool = delegateTool(() => rt);
    const r = await run(tool, { tasks: [{ task: "SLEEP:5000", role: "You are a helper." }], timeoutMinutes: 0.01 }, tui(cwd));
    const summary = await settled(r.details.runId as string);
    expect(summary.status).toBe("failed");
    expect(summary.reason).toBe("timeout");
    expect(summary.text).toContain("timeout after 0.01 min");
  }, 20000);

  it("idle timeout kills a silent run with reason idle-timeout", async () => {
    const cwd = mkRepo();
    const { rt } = mkRuntime(cwd, { delegate: { ...DEFAULT_CONFIG.delegate, idleTimeoutMin: 0.003 } });
    const tool = delegateTool(() => rt);
    const r = await run(tool, { tasks: [{ task: "SLEEP:5000", role: "You are a helper." }] }, tui(cwd));
    const summary = await settled(r.details.runId as string);
    expect(summary.status).toBe("failed");
    expect(summary.reason).toBe("idle-timeout");
    expect(summary.text).toContain("idle-timeout");
  }, 20000);

  it("wait on an already-notified run returns the dedupe notice", async () => {
    const cwd = mkRepo();
    const { rt } = mkRuntime(cwd);
    const tool = delegateTool(() => rt);
    const r = await run(tool, { tasks: [{ task: "hi", role: "You are a helper." }] }, tui(cwd));
    const runId = r.details.runId as string;
    await settled(runId);
    markDelegateNotified(runId);
    const w = await run(delegateWaitTool(() => rt), { runId }, ctxFor(cwd));
    expect(w.details.alreadyNotified).toBe(true);
    expect(text(w)).toContain("dedupe notice");
  }, 20000);

  it("cancel on an already settled run is a no-op; unknown runId errors", async () => {
    const cwd = mkRepo();
    const { rt } = mkRuntime(cwd);
    const tool = delegateTool(() => rt);
    const r = await run(tool, { tasks: [{ task: "hi", role: "You are a helper." }] }, ctxFor(cwd));
    const runId = r.details.runId as string;
    const c = await run(delegateCancelTool(() => rt), { runId }, ctxFor(cwd));
    expect(c.details.already).toBe(true);
    await expect(run(delegateCancelTool(() => rt), { runId: "del-unknown" }, ctxFor(cwd))).rejects.toThrow(/Unknown delegate run/);
    await expect(run(delegateWaitTool(() => rt), { runId: "del-unknown" }, ctxFor(cwd))).rejects.toThrow(/Unknown delegate run/);
  }, 20000);
});

describe("delegate ACP parity: resumeFrom", () => {
  it("copies the old session file, runs explicit tasks with appended guidance, and records resumedFrom", async () => {
    const cwd = mkRepo();
    const { rt, logFile } = mkRuntime(cwd);
    const tool = delegateTool(() => rt);
    const first = await run(tool, { tasks: [{ task: "FAIL:boom", role: "You are a helper." }] }, ctxFor(cwd));
    const oldId = first.details.runId as string;
    expect(first.details.status).toBe("failed");
    const oldDir = delegateRunDir(cwd, oldId);
    const oldSession = fs.readFileSync(path.join(oldDir, "session.jsonl"), "utf8");
    expect(oldSession).toContain("FAIL:");

    const resumed = await run(tool, { resumeFrom: oldId, tasks: [{ task: "resumed ok", role: "You are a helper." }], task: "extra guidance" }, ctxFor(cwd));
    expect(resumed.details.status).toBe("ok");
    const newId = resumed.details.runId as string;
    expect(newId).not.toBe(oldId);
    const newDir = delegateRunDir(cwd, newId);
    expect(fs.readFileSync(path.join(newDir, "session.jsonl"), "utf8")).toContain(oldSession);
    expect(fs.readFileSync(path.join(oldDir, "session.jsonl"), "utf8")).toBe(oldSession);
    const inv = readInvocations(logFile);
    const last = inv[inv.length - 1]!;
    expect(last.session).toBe(path.join(newDir, "session.jsonl"));
    const sf = loadDelegateStatus(cwd, newId)!;
    expect(sf.request?.resumedFrom).toBe(oldId);
    expect(sf.request?.tasks[0]?.task).toContain("Additional guidance for this attempt:\nextra guidance");
  }, 20000);

  it("recovers the saved task list when tasks are omitted", async () => {
    const cwd = mkRepo();
    const { rt } = mkRuntime(cwd);
    const tool = delegateTool(() => rt);
    const first = await run(tool, { tasks: [{ task: "FAIL:boom", role: "You are a helper." }] }, ctxFor(cwd));
    const oldId = first.details.runId as string;
    const resumed = await run(tool, { resumeFrom: oldId, task: "try again" }, ctxFor(cwd));
    const sf = loadDelegateStatus(cwd, resumed.details.runId as string)!;
    expect(sf.request?.tasks[0]?.task).toContain("FAIL:boom");
    expect(sf.request?.tasks[0]?.task).toContain("try again");
  }, 20000);

  it("rejects resuming an ok run, an unknown run, and a run without session files", async () => {
    const cwd = mkRepo();
    const { rt } = mkRuntime(cwd);
    const tool = delegateTool(() => rt);
    const okRun = await run(tool, { tasks: [{ task: "hi", role: "You are a helper." }] }, ctxFor(cwd));
    await expect(run(tool, { resumeFrom: okRun.details.runId }, ctxFor(cwd))).rejects.toThrow(/only failed or cancelled runs can be resumed/);
    await expect(run(tool, { resumeFrom: "del-nope" }, ctxFor(cwd))).rejects.toThrow(/not found under \.pi\/swarm\/delegate/);

    const failed = await run(tool, { tasks: [{ task: "FAIL:x", role: "You are a helper." }] }, ctxFor(cwd));
    fs.rmSync(path.join(delegateRunDir(cwd, failed.details.runId as string), "session.jsonl"));
    await expect(run(tool, { resumeFrom: failed.details.runId }, ctxFor(cwd))).rejects.toThrow(/no session file was saved/);
  }, 20000);
});

describe("delegate ACP parity: fleet + cross-session wait", () => {
  it("lists runs on disk and formats the fleet", async () => {
    const cwd = mkRepo();
    const { rt } = mkRuntime(cwd);
    const tool = delegateTool(() => rt);
    const r = await run(tool, { tasks: [{ task: "hi", role: "You are a helper." }] }, ctxFor(cwd));
    const runId = r.details.runId as string;
    const entries = listDelegateRuns(cwd);
    expect(entries.some((e) => e.runId === runId && e.status === "ok")).toBe(true);
    const fleet = formatFleet(entries);
    expect(fleet).toContain(runId);
    expect(fleet).toContain("[ok]");
    expect(fleet).toContain(path.join(cwd, ".pi", "swarm", "delegate", runId, "out.md"));
  }, 20000);

  it("wait reads out.md of a run from an earlier session (cross-session)", async () => {
    const cwd = mkRepo();
    const { rt } = mkRuntime(cwd);
    const dir = path.join(cwd, ".pi", "swarm", "delegate", "del-old-1");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "out.md"), "OLD OUTPUT\n\nfooter");
    fs.writeFileSync(
      path.join(dir, "status.json"),
      JSON.stringify({
        runId: "del-old-1",
        status: "ok",
        startedAt: 1,
        endedAt: 2,
        results: [{ label: "worker#1", status: "ok" }],
        artifacts: { dir, out: path.join(dir, "out.md"), activity: path.join(dir, "activity.jsonl"), status: path.join(dir, "status.json"), session: [] },
      }),
    );
    const w = await run(delegateWaitTool(() => rt), { runId: "del-old-1" }, ctxFor(cwd));
    expect(text(w)).toContain("OLD OUTPUT");
    expect(w.details.crossSession).toBe(true);
    expect(w.details.status).toBe("ok");
  }, 20000);

  it("markDelegateRead suppresses a notification when out.md was read after the run ended", async () => {
    const cwd = mkRepo();
    const { rt } = mkRuntime(cwd);
    const tool = delegateTool(() => rt);
    const r = await run(tool, { tasks: [{ task: "hi", role: "You are a helper." }] }, ctxFor(cwd));
    const runId = r.details.runId as string;
    const dr = getDelegateRun(runId)!;
    markDelegateRead(dr.artifacts.out);
    expect(dr.consumed).toBe(true);
  }, 20000);
});

describe("delegate ACP parity: index wiring (notifications, recovery, fleet shortcut)", () => {
  type AnyHandler = (ev: unknown, ctx?: unknown) => unknown;
  function harness() {
    const tools = new Map<string, { execute: (...a: never[]) => unknown }>();
    const handlers = new Map<string, AnyHandler[]>();
    const messages: { msg: Record<string, unknown>; opts: Record<string, unknown> }[] = [];
    const shortcuts = new Map<string, { description?: string; handler?: (ctx: unknown) => unknown }>();
    const notices: string[] = [];
    let failSends = 0;
    const pi = {
      registerTool: (t: { name: string }) => {
        tools.set(t.name, t as never);
      },
      registerCommand: () => undefined,
      registerShortcut: (key: string, opts: { description?: string; handler?: (ctx: unknown) => unknown }) => {
        shortcuts.set(key, opts);
      },
      on: (name: string, h: AnyHandler) => {
        const list = handlers.get(name) ?? [];
        list.push(h);
        handlers.set(name, list);
        return () => undefined;
      },
      sendMessage: (msg: Record<string, unknown>, opts: Record<string, unknown>) => {
        if (failSends > 0) {
          failSends--;
          throw new Error("ui gone");
        }
        messages.push({ msg, opts });
      },
    };
    return {
      pi: pi as never,
      tools,
      handlers,
      messages,
      shortcuts,
      notices,
      failNextSend: () => {
        failSends++;
      },
      emit: async (name: string, ev: unknown, ctx?: unknown) => {
        for (const h of handlers.get(name) ?? []) await h(ev, ctx);
      },
    };
  }

  function ctx(cwd: string, notices: string[] = []) {
    return {
      cwd,
      mode: "tui",
      hasUI: true,
      isProjectTrusted: () => true,
      model: { provider: "p", id: "m" },
      ui: { notify: (m: string) => notices.push(m) },
    };
  }

  it("background delegate wakes the lead with a triggerTurn notification; wait then dedupes", async () => {
    const cwd = mkRepo();
    const h = harness();
    swarmSuite(h.pi);
    const c = ctx(cwd);
    await h.emit("session_start", { type: "session_start" }, c);
    const tool = h.tools.get("swarm_delegate")!;
    const r = await run(tool, { tasks: [{ task: "hi", role: "You are a helper." }] }, c);
    expect(r.details.async).toBe(true);
    const runId = r.details.runId as string;
    await settled(runId);
    await wait(100);
    const note = h.messages.find((m) => m.msg.customType === "swarm:delegate-notification");
    expect(note).toBeTruthy();
    expect(String(note!.msg.content)).toContain(runId);
    expect(note!.opts.triggerTurn).toBe(true);
    expect(note!.opts.deliverAs).toBe("followUp");

    const w = await run(h.tools.get("swarm_delegate_wait")!, { runId }, ctxFor(cwd));
    expect(w.details.alreadyNotified).toBe(true);
    await h.emit("session_shutdown", { type: "session_shutdown" }, c);
  }, 20000);

  it("queues a failed notification and flushes it as a Recovery notice on the next agent_end", async () => {
    const cwd = mkRepo();
    const h = harness();
    swarmSuite(h.pi);
    const c = ctx(cwd);
    await h.emit("session_start", { type: "session_start" }, c);
    h.failNextSend();
    const tool = h.tools.get("swarm_delegate")!;
    const r = await run(tool, { tasks: [{ task: "hi", role: "You are a helper." }] }, c);
    const runId = r.details.runId as string;
    await settled(runId);
    await wait(100);
    expect(h.messages.length).toBe(0);
    await h.emit("agent_end", { type: "agent_end" }, c);
    const recovery = h.messages.find((m) => m.msg.customType === "swarm:delegate-recovery");
    expect(recovery).toBeTruthy();
    expect(String(recovery!.msg.content)).toContain("Recovery notice");
    expect(String(recovery!.msg.content)).toContain(runId);
    await h.emit("session_shutdown", { type: "session_shutdown" }, c);
  }, 20000);

  it("registers delegate.fleetShortcut on session_start and notifies the fleet when invoked", async () => {
    const cwd = mkRepo();
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".pi", "swarm.json"), JSON.stringify({ delegate: { fleetShortcut: "alt+d" } }));
    const h = harness();
    swarmSuite(h.pi);
    const notices: string[] = [];
    const c = ctx(cwd, notices);
    await h.emit("session_start", { type: "session_start" }, c);
    const sc = h.shortcuts.get("alt+d");
    expect(sc).toBeTruthy();
    expect(sc!.description).toContain("fleet");
    await sc!.handler?.(c);
    expect(notices.some((n) => n.includes("delegate fleet"))).toBe(true);
    await h.emit("session_shutdown", { type: "session_shutdown" }, c);
  }, 20000);

  it("tool_result on read of out.md marks the run consumed", async () => {
    const cwd = mkRepo();
    const h = harness();
    swarmSuite(h.pi);
    const c = ctx(cwd);
    await h.emit("session_start", { type: "session_start" }, c);
    const r = await run(h.tools.get("swarm_delegate")!, { tasks: [{ task: "hi", role: "You are a helper." }] }, c);
    const runId = r.details.runId as string;
    await settled(runId);
    await wait(100);
    const dr = getDelegateRun(runId)!;
    await h.emit("tool_result", { toolName: "read", input: { path: dr.artifacts.out } }, c);
    expect(dr.consumed).toBe(true);
    await h.emit("session_shutdown", { type: "session_shutdown" }, c);
  }, 20000);
});

afterEach(() => {
  delete process.env.PI_SWARM_DEPTH;
});
