import { describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import type { ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { LEAD_LOOP_MAX_REPEATS, ToolLoopGuard, withLoopGuard } from "../src/core/loopguard.ts";

const ctx = (): ExtensionToolContext => ({ abort: vi.fn() }) as unknown as ExtensionToolContext;

function def(message: string, name = "swarm_agent"): ToolDefinition<ReturnType<typeof Type.Object<Record<never, never>>>, Record<string, unknown>> {
  return {
    name,
    label: name,
    description: "test tool",
    parameters: Type.Object({}),
    async execute() {
      throw new Error(message);
    },
  };
}

const Params = Type.Object({});
type TestDef = ToolDefinition<typeof Params, Record<string, unknown>>;
const failing = (message: string, name = "swarm_agent"): TestDef => ({
  name,
  label: name,
  description: "test tool",
  parameters: Params,
  async execute() {
    throw new Error(message);
  },
});

describe("ToolLoopGuard", () => {
  it("counts consecutive identical failures (tool + first 200 chars)", () => {
    const g = new ToolLoopGuard();
    expect(g.fail("swarm_agent", 'Invalid role name ""')).toBe(1);
    expect(g.fail("swarm_agent", 'Invalid role name ""')).toBe(2);
    expect(g.fail("swarm_agent", 'Invalid role name ""')).toBe(3);
    expect(g.count).toBe(3);
  });

  it("a different error text resets the streak", () => {
    const g = new ToolLoopGuard();
    g.fail("swarm_agent", "one");
    g.fail("swarm_agent", "one");
    expect(g.fail("swarm_agent", "two")).toBe(1);
    expect(g.fail("swarm_agent", "one")).toBe(1);
  });

  it("errors that differ only past 200 chars count as identical", () => {
    const g = new ToolLoopGuard();
    const a = "x".repeat(250) + "-A";
    const b = "x".repeat(250) + "-B";
    g.fail("swarm_agent", a);
    expect(g.fail("swarm_agent", b)).toBe(2);
  });

  it("a different tool resets the streak even with the same text", () => {
    const g = new ToolLoopGuard();
    g.fail("swarm_agent", "same");
    expect(g.fail("swarm_delegate", "same")).toBe(1);
  });

  it("success (ok) resets the streak", () => {
    const g = new ToolLoopGuard();
    g.fail("swarm_agent", "one");
    g.fail("swarm_agent", "one");
    g.ok();
    expect(g.count).toBe(0);
    expect(g.fail("swarm_agent", "one")).toBe(1);
  });
});

describe("withLoopGuard", () => {
  it("rethrows the original error below the threshold and never aborts", async () => {
    const guard = new ToolLoopGuard();
    const c = ctx();
    const wrapped = withLoopGuard(failing("boom"), guard, 3);
    await expect(wrapped.execute("1", {}, undefined, undefined, c)).rejects.toThrow("boom");
    await expect(wrapped.execute("2", {}, undefined, undefined, c)).rejects.toThrow("boom");
    expect(c.abort).not.toHaveBeenCalled();
    expect(guard.count).toBe(2);
  });

  it("trips at maxRepeats: aborts the run and throws CIRCUIT OPEN", async () => {
    const guard = new ToolLoopGuard();
    const c = ctx();
    const wrapped = withLoopGuard(failing('Invalid role name ""'), guard, 3);
    for (let i = 0; i < 2; i++) await expect(wrapped.execute(String(i), {}, undefined, undefined, c)).rejects.toThrow('Invalid role name ""');
    await expect(wrapped.execute("3", {}, undefined, undefined, c)).rejects.toThrow(/CIRCUIT OPEN: swarm_agent failed with the same error 3 times in a row/);
    expect(c.abort).toHaveBeenCalledTimes(1);
  });

  it("a success resets the streak so alternating failures never trip", async () => {
    const guard = new ToolLoopGuard();
    const c = ctx();
    let failNext = true;
    const okDef: TestDef = {
      name: "swarm_agent",
      label: "swarm_agent",
      description: "test tool",
      parameters: Params,
      async execute() {
        if (failNext) {
          failNext = false;
          throw new Error("boom");
        }
        return { content: [{ type: "text", text: "ok" }], details: {} };
      },
    };
    const wrapped = withLoopGuard(okDef, guard, 3);
    for (let i = 0; i < 6; i++) {
      failNext = i % 2 === 1; // success, fail, success, fail, success, fail
      if (failNext) await expect(wrapped.execute(String(i), {}, undefined, undefined, c)).rejects.toThrow("boom");
      else await wrapped.execute(String(i), {}, undefined, undefined, c);
    }
    expect(c.abort).not.toHaveBeenCalled();
    expect(guard.count).toBe(1); // ends on a single failure; the streak never exceeded 1
  });

  it("different errors never trip even at the threshold", async () => {
    const guard = new ToolLoopGuard();
    const c = ctx();
    let n = 0;
    const varying: TestDef = {
      name: "swarm_agent",
      label: "swarm_agent",
      description: "test tool",
      parameters: Params,
      async execute() {
        n += 1;
        throw new Error(`error ${n}`);
      },
    };
    const wrapped = withLoopGuard(varying, guard, 3);
    for (let i = 0; i < 6; i++) await expect(wrapped.execute(String(i), {}, undefined, undefined, c)).rejects.toThrow(/error \d/);
    expect(c.abort).not.toHaveBeenCalled();
  });

  it("counts non-Error throws too", async () => {
    const guard = new ToolLoopGuard();
    const c = ctx();
    const raw: TestDef = {
      name: "swarm_agent",
      label: "swarm_agent",
      description: "test tool",
      parameters: Params,
      async execute() {
        throw "plain string failure";
      },
    };
    const wrapped = withLoopGuard(raw, guard, 2);
    await expect(wrapped.execute("1", {}, undefined, undefined, c)).rejects.toBe("plain string failure");
    await expect(wrapped.execute("2", {}, undefined, undefined, c)).rejects.toThrow(/CIRCUIT OPEN/);
    expect(c.abort).toHaveBeenCalledTimes(1);
  });

  it("passes successful results through unchanged and resets", async () => {
    const guard = new ToolLoopGuard();
    const c = ctx();
    guard.fail("swarm_agent", "old");
    const okDef: TestDef = {
      name: "swarm_agent",
      label: "swarm_agent",
      description: "test tool",
      parameters: Params,
      async execute() {
        return { content: [{ type: "text", text: "done" }], details: {} };
      },
    };
    const wrapped = withLoopGuard(okDef, guard, 2);
    const res = await wrapped.execute("1", {}, undefined, undefined, c);
    expect(res.content).toEqual([{ type: "text", text: "done" }]);
    expect(guard.count).toBe(0);
  });

  it("defaults to LEAD_LOOP_MAX_REPEATS", () => {
    expect(LEAD_LOOP_MAX_REPEATS).toBe(4);
    const guard = new ToolLoopGuard();
    const wrapped = withLoopGuard(failing("boom"), guard);
    expect(wrapped.name).toBe("swarm_agent");
    expect(wrapped.description).toBe("test tool");
  });
});