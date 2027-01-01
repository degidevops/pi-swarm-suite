import { afterEach, describe, expect, it } from "vitest";
import swarmSuite from "../src/index.ts";

function fakePi() {
  const tools: string[] = [];
  const commands: string[] = [];
  const events: string[] = [];
  const pi = {
    registerTool: (t: { name: string }) => tools.push(t.name),
    registerCommand: (n: string) => commands.push(n),
    on: (e: string) => {
      events.push(e);
      return () => undefined;
    },
  };
  return { pi: pi as never, tools, commands, events };
}

const DELEGATE_TOOLS = ["swarm_delegate", "swarm_delegate_cancel", "swarm_delegate_wait"];

afterEach(() => {
  delete process.env.PI_SWARM_DEPTH;
  delete process.env.PI_SWARM_DELEGATE_MAX_DEPTH;
});

describe("extension registration", () => {
  it("registers the lead tools (modes + wait/cancel helpers) under unique swarm_* names plus one /swarm command", () => {
    const f = fakePi();
    swarmSuite(f.pi);
    expect(f.tools.sort()).toEqual([
      "swarm_agent",
      "swarm_delegate",
      "swarm_delegate_cancel",
      "swarm_delegate_wait",
      "swarm_team",
      "swarm_workflow",
    ]);
    expect(f.commands).toEqual(["swarm"]);
    expect(f.events).toEqual(expect.arrayContaining(["session_start", "session_shutdown"]));
  });

  it("inside a swarm child registers only delegate tools (delegate-only nesting), never team/workflow/agent", () => {
    process.env.PI_SWARM_DEPTH = "1";
    const f = fakePi();
    swarmSuite(f.pi);
    expect(f.tools.sort()).toEqual(DELEGATE_TOOLS);
    expect(f.commands).toEqual([]);
  });

  it("registers nothing at the max depth (default 2) or when PI_SWARM_DELEGATE_MAX_DEPTH=1", () => {
    process.env.PI_SWARM_DEPTH = "2";
    const atMax = fakePi();
    swarmSuite(atMax.pi);
    expect(atMax.tools).toEqual([]);
    expect(atMax.commands).toEqual([]);

    process.env.PI_SWARM_DEPTH = "1";
    process.env.PI_SWARM_DELEGATE_MAX_DEPTH = "1";
    const capped = fakePi();
    swarmSuite(capped.pi);
    expect(capped.tools).toEqual([]);
    expect(capped.commands).toEqual([]);
  });
});
