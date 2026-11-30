import { afterEach, describe, expect, it } from "vitest";
import { agent, mkRepo, mkRuntime, wait } from "./helpers.ts";

// Regression test for N-1: the 2.5s fallback timer installed by abort() used to check whether *a*
// turn was pending, not *which* one. A turn that settles quickly and is followed by a new turn before
// the timer fires got killed mid-flight, losing the whole resident context.
afterEach(() => {
  delete process.env.PI_SWARM_PI_BIN;
  delete process.env.PI_FAKE_LOG;
});
const dev = agent("dev", ["read", "write", "edit", "bash"]);

describe("resident: stale abort timer must not kill the next turn", () => {
  it("next turn started right after an abort survives the 2.5s timer", async () => {
    const cwd = mkRepo();
    const { rt } = mkRuntime(cwd, {}, [dev]);
    const ctl = new AbortController();
    const slow = rt.run({ label: "t/ana#1", task: "SLEEP:20000\nWHOAMI", resident: "t/ana", cwd, agent: dev, signal: ctl.signal });
    await wait(600);
    ctl.abort();
    expect((await slow).status).not.toBe("ok");
    // Start the next turn immediately — the old stale timer (2.5s after abort) fired mid-turn and
    // finished the whole worker as "aborted" around t+2.5s.
    const next = await rt.run({ label: "t/ana#2", task: "SLEEP:4000\nWHOAMI", resident: "t/ana", cwd, agent: dev });
    expect(next.status).toBe("ok");
    expect(next.output).toContain("WHOAMI");
    await rt.closeResidents();
  }, 40_000);

  it("abort still kills a turn that is genuinely stuck", async () => {
    const cwd = mkRepo();
    const { rt } = mkRuntime(cwd, {}, [dev]);
    const ctl = new AbortController();
    const slow = rt.run({ label: "t/ana#1", task: "SLEEP:20000\nWHOAMI", resident: "t/ana", cwd, agent: dev, signal: ctl.signal });
    await wait(600);
    ctl.abort();
    // Do NOT start a new turn: the stuck one must still be reaped by the fallback timer.
    const res = await slow;
    expect(res.status).toBe("aborted");
    await rt.closeResidents();
  }, 40_000);
});
