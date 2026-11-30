import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { writeTeamRunning } from "../src/core/attach.ts";
import { teamTool } from "../src/modes/team.ts";
import { agent, ctxFor, mkRepo, mkRuntime, readInvocations, text, wait } from "./helpers.ts";
import { delegateTool } from "../src/modes/delegate.ts";

afterEach(() => {
  delete process.env.PI_SWARM_PI_BIN;
  delete process.env.PI_FAKE_LOG;
});

const dev = agent("dev", ["read", "write", "edit", "bash"]);
type Tool = { execute: (id: string, params: unknown, signal?: undefined, onUpdate?: undefined, ctx?: unknown) => Promise<{ content: { type: string; text?: string }[] }> };
const call = (tool: Tool, cwd: string, params: unknown) => tool.execute("id", params, undefined, undefined, ctxFor(cwd));

describe("global scheduler (F-5)", () => {
  it("maxConcurrency serialises fan-out; raising the cap lets it run in parallel", async () => {
    const cwd = mkRepo();
    const { rt } = mkRuntime(cwd, { maxConcurrency: 1 }, [dev]);
    const tool = delegateTool(() => rt) as unknown as Tool;
    const tasks = { tasks: [{ task: "SLEEP:500" }, { task: "SLEEP:500" }, { task: "SLEEP:500" }] };
    const t0 = Date.now();
    const r = await call(tool, cwd, tasks);
    const serial = Date.now() - t0;
    expect((text(r).match(/: ok/g) ?? []).length).toBe(3);
    expect(serial).toBeGreaterThanOrEqual(1400); // 3 × 500ms queued, not parallel
    rt.config.maxConcurrency = 3; // same runtime, same load — only the cap changes
    const t1 = Date.now();
    const r2 = await call(tool, cwd, tasks);
    const parallel = Date.now() - t1;
    expect((text(r2).match(/: ok/g) ?? []).length).toBe(3);
    expect(parallel).toBeLessThan(serial * 0.75); // clearly faster than the queued run
    await rt.closeResidents();
  }, 90_000);

  it("a worker aborted while queued returns aborted and never launches", async () => {
    const cwd = mkRepo();
    const { rt, logFile } = mkRuntime(cwd, { maxConcurrency: 1 }, [dev]);
    const tool = delegateTool(() => rt) as unknown as Tool;
    const first = call(tool, cwd, { tasks: [{ task: "SLEEP:5000" }] });
    const second = call(tool, cwd, { tasks: [{ task: "SLEEP:5000" }] });
    // Deterministic: wait until the scheduler reports the second worker as queued.
    const deadline = Date.now() + 10_000;
    while (!rt.statusLines().join(" ").includes("1 queued")) {
      if (Date.now() > deadline) throw new Error("second worker never got queued");
      await wait(50);
    }
    rt.abortAll("test");
    const [, b] = await Promise.all([first, second]);
    // The queued worker was woken by abortAll and reported aborted without ever launching.
    expect(text(b)).toContain("aborted");
    expect(readInvocations(logFile).filter((i) => i.mode === "json")).toHaveLength(1);
    await rt.closeResidents();
  }, 60_000);

  it("teammates above maxConcurrency queue instead of being dropped", async () => {
    const cwd = mkRepo();
    const { rt, logFile } = mkRuntime(cwd, { maxConcurrency: 1 }, [dev]);
    const tool = teamTool(() => rt) as unknown as Tool;
    await call(tool, cwd, { action: "create", name: "q", teammates: [
      { name: "a", agent: "dev" }, { name: "b", agent: "dev" }, { name: "c", agent: "dev" },
    ], tasks: [
      { subject: "t1", description: "write 1", files: ["README.md"] },
      { subject: "t2", description: "write 2", files: ["README.md"] },
      { subject: "t3", description: "write 3", files: ["README.md"] },
    ] });
    const r = text(await call(tool, cwd, { action: "run", name: "q" }));
    expect(r).toContain("3 done"); // previously maxConcurrency-1 teammates were silently dropped
    expect(readInvocations(logFile).length).toBeGreaterThanOrEqual(3);
  }, 90_000);

  it("refuses to run a team that another live pi session is running", async () => {
    const cwd = mkRepo();
    const { rt } = mkRuntime(cwd, {}, [dev]);
    const tool = teamTool(() => rt) as unknown as Tool;
    await call(tool, cwd, { action: "create", name: "lock", teammates: [{ name: "a", agent: "dev" }], tasks: [{ subject: "x", description: "ok" }] });
    const dummy = spawn("sleep", ["5"], { stdio: "ignore" });
    try {
      if (dummy.pid === undefined) throw new Error("dummy process has no pid");
      writeTeamRunning(cwd, "lock", { team: "lock", startedAt: Date.now(), mates: [], pid: dummy.pid });
      await expect(call(tool, cwd, { action: "run", name: "lock" })).rejects.toThrow(/already running in another pi session/);
    } finally {
      dummy.kill();
      fs.rmSync(path.join(cwd, ".pi", "swarm", "teams", "lock"), { recursive: true, force: true });
    }
  }, 30_000);
});
