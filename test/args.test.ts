import { describe, expect, it } from "vitest";
import {
  asBool,
  asStringArray,
  prepareAgentArgs,
  prepareAskArgs,
  prepareDecideArgs,
  prepareDelegateArgs,
  prepareMessageArgs,
  prepareTeamArgs,
  prepareWorkflowArgs,
} from "../src/core/args.ts";
import { assertSafeName, isSafeName } from "../src/core/util.ts";
import { validateWorkflow, type Stage } from "../src/modes/workflow.ts";
import { agentTool } from "../src/modes/agent.ts";
import { delegateTool } from "../src/modes/delegate.ts";
import { teamTool } from "../src/modes/team.ts";
import { workflowTool } from "../src/modes/workflow.ts";

type O = Record<string, any>;

describe("names are never coerced from non-strings (RegExp.test(undefined) is true)", () => {
  it("rejects undefined/null/numbers with a message that says the argument never arrived", () => {
    expect(isSafeName(undefined)).toBe(false);
    expect(isSafeName(null)).toBe(false);
    expect(isSafeName(123)).toBe(false);
    expect(() => assertSafeName(undefined, "team name")).toThrow(/Invalid team name \(missing\).*never arrived/);
    expect(() => assertSafeName("", "role name")).toThrow(/Invalid role name "".*send it explicitly/);
    expect(assertSafeName("ok-1_x")).toBe("ok-1_x");
  });
});

describe("coercers", () => {
  it("asStringArray accepts JSON strings, comma lists and numbers", () => {
    expect(asStringArray('["read","grep"]')).toEqual(["read", "grep"]);
    expect(asStringArray("read, grep\nfind")).toEqual(["read", "grep", "find"]);
    expect(asStringArray([1, "2"])).toEqual(["1", "2"]);
    expect(asStringArray(3)).toEqual(["3"]);
    expect(asStringArray(undefined)).toBeUndefined();
  });
  it("asBool leaves unknown strings alone", () => {
    expect(asBool("true")).toBe(true);
    expect(asBool("No")).toBe(false);
    expect(asBool("maybe")).toBe("maybe");
  });
});

describe("prepareArguments per tool", () => {
  it("swarm_agent: aliased name, string tools", () => {
    const r = prepareAgentArgs({ action: "define", role: "db-auditor", description: "d", prompt: "p", tools: "read,grep", overwrite: "true" }) as O;
    expect(r).toMatchObject({ name: "db-auditor", tools: ["read", "grep"], overwrite: true });
    expect(r.role).toBeUndefined();
  });
  it("swarm_delegate: stringified tasks, single object, prompt alias, stringified tools", () => {
    const r = prepareDelegateArgs({ tasks: JSON.stringify([{ prompt: "do x", tools: "read, ls", worktree: "false" }]), chain: "true" }) as O;
    expect(r.chain).toBe(true);
    expect(r.tasks[0]).toMatchObject({ task: "do x", tools: ["read", "ls"], worktree: false });
    expect((prepareDelegateArgs({ tasks: { task: "solo" } }) as O).tasks).toEqual([{ task: "solo" }]);
  });
  it("swarm_team: team alias, numeric deps/taskId, teammate + task aliases", () => {
    const r = prepareTeamArgs({
      action: "create",
      team: "feat",
      taskId: 3,
      teammates: JSON.stringify([{ member: "impl", agent: "a", owns: "src/**" }]),
      tasks: [{ title: "T", task: "do", deps: [1, 2], files: "src/**", plan: "true" }],
      message: "hi",
      recipient: "impl",
    }) as O;
    expect(r).toMatchObject({ name: "feat", taskId: "3", text: "hi", to: "impl" });
    expect(r.teammates[0]).toMatchObject({ name: "impl", owns: ["src/**"] });
    expect(r.tasks[0]).toMatchObject({ subject: "T", description: "do", deps: ["1", "2"], files: ["src/**"], plan: true });
  });
  it("swarm_workflow: infers the forgotten kind, aliases, string items", () => {
    const r = prepareWorkflowArgs({ stages: [{ name: "scan", prompt: "Audit {item}", items: "a.ts,b.ts" }, { id: "sum", template: "S {results}" }], background: "true" }) as O;
    expect(r.background).toBe(true);
    expect(r.stages[0]).toMatchObject({ id: "scan", template: "Audit {item}", items: ["a.ts", "b.ts"], kind: "fanout" });
    expect(r.stages[1].kind).toBe("single");
  });
  it("inline role fields: teammate/stage aliases, and `prompt` stays the stage template", () => {
    const t = prepareTeamArgs({ action: "create", name: "t", teammates: [{ name: "a", system_prompt: "SP", tools: "read,grep" }] }) as O;
    expect(t.teammates[0]).toMatchObject({ systemPrompt: "SP", tools: ["read", "grep"] });
    const w = prepareWorkflowArgs({ stages: [{ id: "s", prompt: "Audit {item}", items: ["a"], role: "RP", tools: '["read"]' }] }) as O;
    expect(w.stages[0]).toMatchObject({ template: "Audit {item}", systemPrompt: "RP", tools: ["read"], kind: "fanout" });
  });
  it("child tools: text/question/decision aliases do not contaminate each other", () => {
    expect(prepareMessageArgs({ recipient: "lead", message: "m" })).toMatchObject({ to: "lead", text: "m" });
    expect(prepareAskArgs({ to: "lead", text: "q?" })).toMatchObject({ question: "q?" });
    expect(prepareDecideArgs({ message: "use X", notify: "a,b" })).toMatchObject({ decision: "use X", notify: ["a", "b"] });
    expect(prepareMessageArgs({ to: "lead", text: "keep" })).toMatchObject({ text: "keep" });
  });
  it("never throws on garbage and returns non-objects untouched", () => {
    for (const g of [undefined, null, 5, "plain", [], { tasks: 7 }, { stages: "oops" }]) {
      for (const f of [prepareAgentArgs, prepareDelegateArgs, prepareTeamArgs, prepareWorkflowArgs, prepareMessageArgs]) expect(() => f(g)).not.toThrow();
    }
    expect(prepareTeamArgs(5)).toBe(5);
  });
  it("all four orchestration tools are wired to a normaliser", () => {
    const rt = (() => ({})) as never;
    for (const t of [agentTool(rt), delegateTool(rt), teamTool(rt), workflowTool(rt)]) expect(typeof (t as O).prepareArguments).toBe("function");
  });
});

describe("validation messages", () => {
  it("validateWorkflow reports a missing template/kind/id instead of throwing a TypeError", () => {
    const bad = [{ id: undefined, kind: "bogus", template: undefined }] as unknown as Stage[];
    const errs = validateWorkflow(bad);
    expect(errs.join("\n")).toMatch(/invalid id null/);
    expect(errs.join("\n")).toMatch(/kind must be/);
    expect(errs.join("\n")).toMatch(/template is empty or missing/);
  });
  it("swarm_team without a name fails with a clear message (not a path TypeError)", async () => {
    const tool = teamTool((() => ({ cwd: "/tmp" })) as never);
    await expect(tool.execute("id", { action: "status" } as never, undefined as never, undefined as never, { cwd: "/tmp" } as never)).rejects.toThrow(/needs "name".*Invalid team name \(missing\)/);
  });
  it("swarm_delegate rejects an empty task and shows which keys arrived", async () => {
    const tool = delegateTool((() => ({ cwd: "/tmp" })) as never);
    await expect(tool.execute("id", { tasks: [{ agent: "x" }] } as never, undefined as never, undefined as never, { cwd: "/tmp" } as never)).rejects.toThrow(/tasks\[0\]\.task is empty or missing.*agent/);
  });
});
