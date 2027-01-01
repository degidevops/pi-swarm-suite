import { describe, expect, it } from "vitest";
import {
  asBool,
  asStringArray,
  prepareAgentArgs,
  prepareAskArgs,
  prepareDecideArgs,
  prepareCancelArgs,
  prepareDelegateArgs,
  prepareMessageArgs,
  prepareWaitArgs,
  prepareTeamArgs,
  prepareWorkflowArgs,
} from "../src/core/args.ts";
import { Value } from "typebox/value";
import { assertSafeName, isSafeName } from "../src/core/util.ts";
import { validateWorkflow, type Stage } from "../src/modes/workflow.ts";
import { AgentParams, agentTool, resolveRoleName } from "../src/modes/agent.ts";
import { delegateCancelTool, delegateTool, delegateWaitTool } from "../src/modes/delegate.ts";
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
  it("swarm_agent: a blank name is dropped so the derive path can run (H-1), numeric names coerce (L-2)", () => {
    expect((prepareAgentArgs({ action: "define", name: "" }) as O).name).toBeUndefined();
    expect((prepareAgentArgs({ action: "define", name: "   " }) as O).name).toBeUndefined();
    expect((prepareAgentArgs({ action: "define", name: 7 }) as O).name).toBe("7");
    // pi validates AFTER prepareArguments: the blank-name call must pass the schema, then execute() derives the name.
    const prepared = prepareAgentArgs({ action: "define", name: "", description: "Audits SQL migrations", prompt: "You audit." }) as O;
    expect(Value.Check(AgentParams, prepared)).toBe(true);
    expect(resolveRoleName(prepared, "define")).toMatchObject({ name: "audits-sql-migrations", derived: true });
  });
  it("swarm_agent: L-3 — derives a name from the prompt's first words when nothing else is there", () => {
    const prepared = prepareAgentArgs({ action: "define", prompt: "You audit SQL migrations for unsafe patterns." }) as O;
    expect(resolveRoleName(prepared, "define")).toMatchObject({ name: "you-audit-sql-migrations-for", derived: true });
    // description still wins over the prompt fallback
    const both = prepareAgentArgs({ action: "define", description: "Audits SQL migrations", prompt: "You audit." }) as O;
    expect(resolveRoleName(both, "define")).toMatchObject({ name: "audits-sql-migrations", derived: true });
  });
  it("swarm_delegate: stringified tasks, single object, prompt alias, stringified tools", () => {
    const r = prepareDelegateArgs({ tasks: JSON.stringify([{ prompt: "do x", tools: "read, ls", worktree: "false" }]), chain: "true" }) as O;
    expect(r.chain).toBe(true);
    expect(r.tasks[0]).toMatchObject({ task: "do x", tools: ["read", "ls"], worktree: false });
    expect((prepareDelegateArgs({ tasks: { task: "solo" } }) as O).tasks).toEqual([{ task: "solo" }]);
  });
  it("swarm_delegate: async/resume/thinking/cwd/timeout aliases and coercions", () => {
    const r = prepareDelegateArgs({
      tasks: JSON.stringify([{ task: "t" }]),
      background: "true",
      resume_from: 42,
      thinking_level: "high",
      timeout_minutes: "3",
      show_thinking: "yes",
      cwd: "sub",
      guidance: "more",
    }) as O;
    expect(r).toMatchObject({
      async: true,
      resumeFrom: "42",
      thinkingLevel: "high",
      timeoutMinutes: 3,
      showThinking: true,
      cwd: "sub",
      task: "more",
    });
  });
  it("swarm_delegate_wait / swarm_delegate_cancel normalise runId and timeoutSec", () => {
    expect(prepareWaitArgs({ run_id: "del-1", timeout_sec: "30" })).toMatchObject({ runId: "del-1", timeoutSec: 30 });
    expect(prepareWaitArgs({ id: 7 })).toMatchObject({ runId: "7" });
    expect(prepareCancelArgs({ run_id: 9 })).toMatchObject({ runId: "9" });
    expect(prepareCancelArgs({ run: "del-2" })).toMatchObject({ runId: "del-2" });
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
    // M-2: a safe-name `role` on a stage means the stage's `agent`, not an inline system prompt.
    const w = prepareWorkflowArgs({ stages: [{ id: "s", prompt: "Audit {item}", items: ["a"], role: "RP", tools: '["read"]' }] }) as O;
    expect(w.stages[0]).toMatchObject({ template: "Audit {item}", agent: "RP", tools: ["read"], kind: "fanout" });
    expect(w.stages[0].systemPrompt).toBeUndefined();
    expect(w.stages[0].role).toBeUndefined();
  });
  it("swarm_workflow: top-level items move into the only stage that lacks them (R-DF-04 recovery)", () => {
    const r = prepareWorkflowArgs({ stages: [{ id: "audit", template: "Audit {item}" }], items: ["src/a.ts", "src/b.ts"] }) as O;
    expect(r.stages[0]).toMatchObject({ id: "audit", items: ["src/a.ts", "src/b.ts"], kind: "fanout" });
    expect(r.items).toBeUndefined();
    // A top-level items value may also be a string (JSON array or comma list), like stage items.
    const str = prepareWorkflowArgs({ stages: [{ id: "audit", template: "Audit {item}" }], items: "src/a.ts, src/b.ts" }) as O;
    expect(str.stages[0]).toMatchObject({ items: ["src/a.ts", "src/b.ts"], kind: "fanout" });
    // Ambiguous (two stages lack items): dropped, never guessed.
    const amb = prepareWorkflowArgs({ stages: [{ id: "a", template: "A {item}" }, { id: "b", template: "B {item}" }], items: ["x"] }) as O;
    expect(amb.stages[0].items).toBeUndefined();
    expect(amb.stages[1].items).toBeUndefined();
    expect(amb.items).toBeUndefined();
  });
  it("swarm_workflow: top-level input list feeds the only hungry fanout stage (R-DF-04b recovery)", () => {
    const r = prepareWorkflowArgs({
      stages: [{ id: "audit", kind: "fanout", template: "Audit {item}" }, { id: "reduce", kind: "single", template: "merge {results}" }],
      input: "src/runtime.ts, src/modes/team.ts, src/core/git.ts and src/core/child.ts",
    }) as O;
    expect(r.stages[0]).toMatchObject({ id: "audit", kind: "fanout", items: ["src/runtime.ts", "src/modes/team.ts", "src/core/git.ts and src/core/child.ts"] });
    expect(r.input).toBeUndefined();
    expect(r.stages[1].items).toBeUndefined(); // the single stage is never touched
    // Ambiguous (two hungry fanout stages): left alone, never guessed.
    const amb = prepareWorkflowArgs({ stages: [{ id: "a", kind: "fanout", template: "A {item}" }, { id: "b", kind: "fanout", template: "B {item}" }], input: "x, y" }) as O;
    expect(amb.stages[0].items).toBeUndefined();
    expect(amb.stages[1].items).toBeUndefined();
    expect(amb.input).toBe("x, y");
    // A stage that already has items is never overwritten.
    const own = prepareWorkflowArgs({ stages: [{ id: "a", kind: "fanout", template: "A {item}", items: ["z"] }], input: "x, y" }) as O;
    expect(own.stages[0].items).toEqual(["z"]);
    expect(own.input).toBe("x, y");
  });
  it("swarm_workflow: fills a hungry fanout stage from file paths in the call's own prose (R-DF-04c recovery)", () => {
    // Mirrors CI run 50963328087 R-DF-04: the model said "adding it now" but the call had no items;
    // the targets were listed in the reduce stage's template of the SAME call. The placeholder
    // src/path/file.ts and the output doc docs/PROPOSAL-next.md must NOT become fan-out targets.
    const r = prepareWorkflowArgs({
      stages: [
        { id: "audit", kind: "fanout", template: "Audit the file {item} for issues. Cite file:line.", agent: "safety-auditor", worktree: true },
        { id: "reduce", kind: "single", template: "You received per-file reports (one per file: src/runtime.ts, src/modes/team.ts, src/core/git.ts and src/core/child.ts). Citation: src/path/file.ts:LINE. Write docs/PROPOSAL-next.md.", items: [], tools: ["read", "grep"] },
      ],
    }) as O;
    expect(r.stages[0]).toMatchObject({
      id: "audit",
      kind: "fanout",
      items: ["src/runtime.ts", "src/modes/team.ts", "src/core/git.ts", "src/core/child.ts"],
    });
    // Ambiguous (two hungry fanout stages): left alone even though paths exist in the call.
    const amb = prepareWorkflowArgs({
      stages: [
        { id: "a", kind: "fanout", template: "A {item}" },
        { id: "b", kind: "fanout", template: "B {item}" },
        { id: "meta", kind: "single", template: "See src/one.ts and src/two.ts" },
      ],
    }) as O;
    expect(amb.stages[0].items).toBeUndefined();
    expect(amb.stages[1].items).toBeUndefined();
    // Too few distinct paths: no guess.
    const few = prepareWorkflowArgs({
      stages: [{ id: "a", kind: "fanout", template: "A {item}" }, { id: "meta", kind: "single", template: "See src/only.ts" }],
    }) as O;
    expect(few.stages[0].items).toBeUndefined();
    // Placeholder-only prose: no guess.
    const ph = prepareWorkflowArgs({
      stages: [{ id: "a", kind: "fanout", template: "A {item}" }, { id: "meta", kind: "single", template: "Cite src/path/file.ts:LINE" }],
    }) as O;
    expect(ph.stages[0].items).toBeUndefined();
  });
  it("swarm_workflow: blank from is dropped, not rejected (R-DF-04)", () => {
    // CI run 50993354687: the model sent from:"" on the first stage — a blank `from` is the same as none.
    const r = prepareWorkflowArgs({
      stages: [
        { id: "audit", kind: "fanout", template: "A {item}", items: ["src/a.ts"], from: "" },
        { id: "reduce", kind: "single", template: "B", from: "audit" },
      ],
    }) as O;
    expect(r.stages[0].from).toBeUndefined();
    expect(r.stages[1].from).toBe("audit");
  });
  it("validateWorkflow: a bad from lists the stages seen so far", () => {
    const errs = validateWorkflow([{ id: "a", kind: "single", template: "T", from: "nope" }] as unknown as Stage[]);
    expect(errs.join("\n")).toMatch(/from "nope" must be an earlier stage.*stages seen so far: none/);
  });
  it("swarm_workflow: free-text `role` is an inline systemPrompt; explicit agent wins over a role name", () => {
    const w = prepareWorkflowArgs({ stages: [{ id: "s", template: "T", role: "You audit code. Cite file:line." }] }) as O;
    expect(w.stages[0]).toMatchObject({ systemPrompt: "You audit code. Cite file:line." });
    expect(w.stages[0].agent).toBeUndefined();
    const w2 = prepareWorkflowArgs({ stages: [{ id: "s", template: "T", agent: "explicit", role: "other" }] }) as O;
    expect(w2.stages[0].agent).toBe("explicit");
  });
  it("swarm_team: top-level description aliases for team_task_add (L-2)", () => {
    const r = prepareTeamArgs({ action: "team_task_add", taskId: 2, task: "do X", details: "extra" }) as O;
    expect(r).toMatchObject({ description: "do X", taskId: "2" });
    expect(r.task).toBeUndefined();
    expect(r.details).toBeUndefined();
  });
  it("child tools: text/question/decision aliases do not contaminate each other", () => {
    expect(prepareMessageArgs({ recipient: "lead", message: "m" })).toMatchObject({ to: "lead", text: "m" });
    expect(prepareAskArgs({ to: "lead", text: "q?" })).toMatchObject({ question: "q?" });
    expect(prepareDecideArgs({ message: "use X", notify: "a,b" })).toMatchObject({ decision: "use X", notify: ["a", "b"] });
    expect(prepareMessageArgs({ to: "lead", text: "keep" })).toMatchObject({ text: "keep" });
  });
  it("never throws on garbage and returns non-objects untouched", () => {
    for (const g of [undefined, null, 5, "plain", [], { tasks: 7 }, { stages: "oops" }]) {
      for (const f of [prepareAgentArgs, prepareDelegateArgs, prepareWaitArgs, prepareCancelArgs, prepareTeamArgs, prepareWorkflowArgs, prepareMessageArgs]) expect(() => f(g)).not.toThrow();
    }
    expect(prepareTeamArgs(5)).toBe(5);
  });
  it("all four orchestration tools are wired to a normaliser", () => {
    const rt = (() => ({})) as never;
    for (const t of [agentTool(rt), delegateTool(rt), teamTool(rt), workflowTool(rt)]) expect(typeof (t as O).prepareArguments).toBe("function");
    for (const t of [delegateWaitTool(rt), delegateCancelTool(rt)]) expect(typeof (t as O).prepareArguments).toBe("function");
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
  it("swarm_team message without text fails teachably, before touching the team dir (R-DF-02)", async () => {
    const tool = teamTool((() => ({ cwd: "/tmp" })) as never);
    await expect(tool.execute("id", { action: "message", name: "t1", to: "tests", kind: "answer", taskId: "2" } as never, undefined as never, undefined as never, { cwd: "/tmp" } as never)).rejects.toThrow(/message requires "to" and "text" \(received: action, name, to, kind, taskId\).*action="approve"\/"revise" with taskId and text/);
  });
  it("swarm_team approve without taskId fails teachably", async () => {
    const tool = teamTool((() => ({ cwd: "/tmp" })) as never);
    await expect(tool.execute("id", { action: "approve", name: "t1" } as never, undefined as never, undefined as never, { cwd: "/tmp" } as never)).rejects.toThrow(/approve requires taskId.*received: action, name/);
  });
  it("swarm_delegate rejects an empty task and shows which keys arrived", async () => {
    const tool = delegateTool((() => ({ cwd: "/tmp" })) as never);
    await expect(tool.execute("id", { tasks: [{ agent: "x" }] } as never, undefined as never, undefined as never, { cwd: "/tmp" } as never)).rejects.toThrow(/tasks\[0\]\.task is empty or missing.*agent/);
  });
});
