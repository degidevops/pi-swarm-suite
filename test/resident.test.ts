import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { teamTool, teamDir } from "../src/modes/team.ts";
import { TaskStore } from "../src/core/tasks.ts";
import { Mailbox } from "../src/core/mailbox.ts";
import { readLog } from "../src/core/eventlog.ts";
import { readPresence } from "../src/core/presence.ts";
import { branchExists } from "../src/core/git.ts";
import { agent, ctxFor, mkRepo, mkRuntime, readInvocations, text, wait } from "./helpers.ts";

afterEach(() => {
  delete process.env.PI_SWARM_PI_BIN;
  delete process.env.PI_FAKE_LOG;
});
const exec = (tool: { execute: unknown }, cwd: string, params: unknown) =>
  (tool.execute as (...a: unknown[]) => Promise<{ content: { type: string; text?: string }[] }>)("id", params, undefined, undefined, ctxFor(cwd));
const dev = agent("dev", ["read", "write", "edit", "bash"]);
const num = (s: string, k: string) => Number(new RegExp(`${k}=(\\d+)`).exec(s)?.[1]);

describe("Runtime: resident workers", () => {
  it("runs several tasks in the SAME process, in order, with per-turn output", async () => {
    const cwd = mkRepo();
    const { rt, logFile } = mkRuntime(cwd, {}, [dev]);
    const turn = (label: string, task: string) => rt.run({ label, task, resident: "t/ana", cwd, agent: dev, steerable: true });
    const [a, b, c] = await Promise.all([turn("t/ana#1", "one WHOAMI"), turn("t/ana#2", "two WHOAMI"), turn("t/ana#3", "three WHOAMI")]);
    expect([a, b, c].every((r) => r.status === "ok")).toBe(true);
    expect(new Set([a, b, c].map((r) => num(r.output, "pid"))).size).toBe(1); // one process
    expect([a, b, c].map((r) => num(r.output, "turn"))).toEqual([1, 2, 3]); // serialised, in call order
    expect(a.output).toContain("one");
    expect(c.output).toContain("three");
    expect(readInvocations(logFile)).toHaveLength(1);
    expect(rt.hasResident("t/ana")).toBe(true);
    await rt.closeResidents("t/");
    expect(rt.hasResident("t/ana")).toBe(false);
  }, 30_000);

  it("recycles a resident after maxTasks turns and hands over recent output (N-2)", async () => {
    const cwd = mkRepo();
    const { rt, logFile } = mkRuntime(cwd, { resident: { maxTasks: 2, recycleOn: "tasks" } }, [dev]);
    const turn = (label: string, task: string) => rt.run({ label, task, resident: "t/ana", cwd, agent: dev });
    const [a, b] = await Promise.all([turn("t/ana#1", "one WHOAMI"), turn("t/ana#2", "two WHOAMI")]);
    expect([a, b].every((r) => r.status === "ok")).toBe(true);
    expect(num(a.output, "pid")).toBe(num(b.output, "pid")); // same process for the first maxTasks turns
    expect(readInvocations(logFile)).toHaveLength(1);
    const c = await turn("t/ana#3", "three WHOAMI");
    expect(c.status).toBe("ok");
    expect(num(c.output, "pid")).not.toBe(num(a.output, "pid")); // recycled: a fresh process
    expect(readInvocations(logFile)).toHaveLength(2);
    // The fake pi echoes the first line of the task: it is the handover block now.
    expect(c.output).toContain("Handover from previous worker");
    expect(num(c.output, "turn")).toBe(1); // the new process starts its own turn counter
    await rt.closeResidents();
  }, 30_000);

  it("replaces a resident that died, instead of failing every later task", async () => {
    const cwd = mkRepo();
    const { rt, logFile } = mkRuntime(cwd, {}, [dev]);
    const first = await rt.run({ label: "t/ana#1", task: "a WHOAMI", resident: "t/ana", cwd, agent: dev });
    await rt.closeResidents("t/"); // simulates a crash/kill
    const second = await rt.run({ label: "t/ana#2", task: "b WHOAMI", resident: "t/ana", cwd, agent: dev });
    expect(second.status).toBe("ok");
    expect(num(second.output, "pid")).not.toBe(num(first.output, "pid"));
    expect(readInvocations(logFile)).toHaveLength(2);
    await rt.closeResidents();
  }, 30_000);

  it("after an aborted turn the resident takes the next task", async () => {
    const cwd = mkRepo();
    const { rt } = mkRuntime(cwd, {}, [dev]);
    const ctl = new AbortController();
    const slow = rt.run({ label: "t/ana#1", task: "SLEEP:20000\nWHOAMI", resident: "t/ana", cwd, agent: dev, signal: ctl.signal });
    await wait(600);
    ctl.abort();
    expect((await slow).status).not.toBe("ok");
    const next = await rt.run({ label: "t/ana#2", task: "fine WHOAMI", resident: "t/ana", cwd, agent: dev });
    expect(next.status).toBe("ok");
    await rt.closeResidents();
  }, 40_000);
});

describe("team: resident teammates", () => {
  it("one process and one stable working directory per teammate across tasks; branches stay per task", async () => {
    const cwd = mkRepo();
    const { rt, logFile } = mkRuntime(cwd, { maxConcurrency: 1 }, [dev]);
    const tool = teamTool(() => rt);
    await exec(tool, cwd, {
      action: "create",
      name: "r1",
      teammates: [{ name: "ana", agent: "dev" }],
      tasks: [
        { subject: "first", description: "WRITE:a.txt=1\nWHOAMI" },
        { subject: "second", description: "WRITE:b.txt=2\nWHOAMI", deps: ["1"] },
      ],
    });
    const out = text(await exec(tool, cwd, { action: "run", name: "r1" }));
    expect(out).toContain("2 done");
    const store = new TaskStore(path.join(teamDir(cwd, "r1"), "tasks"));
    const [t1, t2] = [store.get("1")!, store.get("2")!];
    expect(num(t1.result ?? "", "pid")).toBe(num(t2.result ?? "", "pid"));
    expect([num(t1.result ?? "", "turn"), num(t2.result ?? "", "turn")]).toEqual([1, 2]);
    expect(/cwd=(\S+)/.exec(t1.result ?? "")?.[1]).toBe(/cwd=(\S+)/.exec(t2.result ?? "")?.[1]);
    expect(readInvocations(logFile).filter((i) => i.mode === "rpc")).toHaveLength(1);
    // per-task branches survive; the second one contains the first one's work (dependency chaining)
    expect(await branchExists(cwd, "swarm/r1/1")).toBe(true);
    expect(await branchExists(cwd, "swarm/r1/2")).toBe(true);
    // everything is cleaned up afterwards: no residents, no presence, no leftover home worktree
    expect(rt.hasResident("r1/ana")).toBe(false);
    expect(readPresence(teamDir(cwd, "r1"), "ana")).toBeUndefined();
    expect(fs.readdirSync(path.join(cwd, ".pi", "swarm", "worktrees")).filter((n) => n.includes("home"))).toEqual([]);
    expect(fs.existsSync(path.join(cwd, "b.txt"))).toBe(false); // nothing merged without the human
  }, 60_000);

  it("the second task is told it is the same teammate continuing", async () => {
    const cwd = mkRepo();
    const { rt } = mkRuntime(cwd, { maxConcurrency: 1 }, [dev]);
    const tool = teamTool(() => rt);
    await exec(tool, cwd, {
      action: "create",
      name: "r2",
      teammates: [{ name: "ana", agent: "dev" }],
      tasks: [
        { subject: "first", description: "x" },
        { subject: "second", description: "y", deps: ["1"] },
      ],
    });
    await exec(tool, cwd, { action: "run", name: "r2" });
    const store = new TaskStore(path.join(teamDir(cwd, "r2"), "tasks"));
    expect(store.get("2")?.result).toBeTruthy();
    expect(store.get("1")?.result).not.toContain("CONTINUING");
    expect(store.get("2")?.result).toContain("CONTINUING");
  }, 60_000);

  it("wakes an IDLE resident teammate to answer a question while a colleague is still busy", async () => {
    const cwd = mkRepo();
    const { rt } = mkRuntime(cwd, { maxConcurrency: 2, worktrees: false }, [dev]);
    const tool = teamTool(() => rt);
    await exec(tool, cwd, {
      action: "create",
      name: "r3",
      teammates: [{ name: "ana", agent: "dev" }, { name: "bo", agent: "dev" }],
      tasks: [
        { subject: "quick", description: "WHOAMI" }, // ana (or bo) finishes at once and goes idle
        { subject: "slow", description: "SLEEP:4000\nWHOAMI" },
      ],
    });
    const dir = teamDir(cwd, "r3");
    const running = exec(tool, cwd, { action: "run", name: "r3" });
    // wait until somebody is an idle resident, then ask them a question from the other teammate
    let idle: string | undefined;
    for (let i = 0; i < 60 && !idle; i++) {
      await wait(100);
      idle = ["ana", "bo"].find((m) => readPresence(dir, m) === "idle");
    }
    expect(idle).toBeTruthy();
    new Mailbox(path.join(dir, "inbox")).send(idle === "ana" ? "bo" : "ana", idle as string, "which port do we use?", { kind: "question" });
    const out = text(await running);
    expect(out).toContain("2 done");
    const events = readLog(path.join(dir, "log.jsonl"));
    expect(events.some((e) => e.type === "woke" && e.mate === idle)).toBe(true);
  }, 60_000);
});

describe("resident wake control (N-3)", () => {
  it("stops waking a resident after wake.maxPerMate turns and alerts the lead", async () => {
    const cwd = mkRepo();
    const { rt } = mkRuntime(cwd, { wake: { maxPerMate: 2, cooldownSec: 0 } }, [dev]);
    const alerts: { kind: string; text: string }[] = [];
    rt.onAlert = (a) => alerts.push({ kind: a.kind, text: a.text });
    const tool = teamTool(() => rt);
    await exec(tool, cwd, {
      action: "create",
      name: "r5",
      teammates: [{ name: "ana", agent: "dev" }, { name: "bo", agent: "dev" }],
      tasks: [
        { subject: "quick", description: "WHOAMI" },
        { subject: "slow", description: "SLEEP:8000" },
      ],
    });
    const dir = teamDir(cwd, "r5");
    const logFile = path.join(dir, "log.jsonl");
    const wokeCount = (mate: string) => readLog(logFile).filter((e) => e.type === "woke" && e.mate === mate).length;
    const running = exec(tool, cwd, { action: "run", name: "r5" });
    const mb = new Mailbox(path.join(dir, "inbox"));
    const until = async (pred: () => boolean, ms = 15_000) => {
      const deadline = Date.now() + ms;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error("condition never became true");
        await wait(100);
      }
    };
    // Wait until ana finished the quick task (resident + idle). Messages sent while she was busy
    // would be steered into her running worker instead of triggering a wake.
    let anaIdle = false;
    for (let i = 0; i < 80 && !anaIdle; i++) {
      await wait(100);
      anaIdle = readPresence(dir, "ana") === "idle";
    }
    expect(anaIdle).toBe(true);
    // q2 carries a WRITE directive the fake worker would normally execute — the wake turn must flag
    // it (post-wake dirty check), and the wake cap must stop wake #3.
    mb.send("bo", "ana", "q1", { kind: "question" });
    await until(() => wokeCount("ana") >= 1);
    mb.send("bo", "ana", "please check\nWRITE:evil.txt=1", { kind: "question" });
    await until(() => wokeCount("ana") >= 2);
    await until(() => readLog(logFile).some((e) => e.type === "wake_dirty" && e.mate === "ana"));
    mb.send("bo", "ana", "q3", { kind: "question" });
    await until(() => readLog(logFile).some((e) => e.type === "wake_suppressed" && e.mate === "ana"));
    expect(wokeCount("ana")).toBe(2); // cap respected, no further wakes
    expect(alerts.some((a) => a.text.includes("wake cap"))).toBe(true); // lead is told to answer instead
    expect(alerts.some((a) => a.text.includes("mail-wake turn modified files"))).toBe(true); // dirty wake surfaced
    await running; // the run still settles normally
  }, 60_000);
});
