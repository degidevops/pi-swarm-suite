import { describe, expect, it, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Ledger } from "../src/core/ledger.ts";

afterEach(() => {
  delete process.env.PI_SWARM_PI_BIN;
});

describe("Ledger persistence (F-4)", () => {
  it("restores totals and per-agent usage from the event file across restarts", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-ledger-"));
    const file = path.join(dir, "ledger.jsonl");
    const a = new Ledger({ file });
    a.add({ input: 100, output: 50, cost: 0.2, turns: 2, agent: "alice" }, { label: "t/a#1", model: "m" });
    a.add({ input: 10, output: 5, cost: 0.05, agent: "bob" });

    const b = new Ledger({ file });
    expect(b.snapshot()).toEqual({ input: 110, output: 55, cacheRead: 0, cacheWrite: 0, cost: 0.25, turns: 2 });
    expect(b.agentCost("alice")).toBeCloseTo(0.2, 5);
    expect(b.agentCost("bob")).toBeCloseTo(0.05, 5);
    // A restart with a budget that the restored total already crosses must immediately refuse to run.
    const c = new Ledger({ file, budget: { usd: 0.1 } });
    expect(c.exceeded()).toBe(true);
    expect(c.blockReason()).toContain("USD");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does not re-append loaded events (file stays one-line-per-event)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-ledger-"));
    const file = path.join(dir, "ledger.jsonl");
    new Ledger({ file }).add({ cost: 1 });
    const linesAfterWrite = fs.readFileSync(file, "utf-8").trim().split("\n").length;
    new Ledger({ file }); // load only
    expect(fs.readFileSync(file, "utf-8").trim().split("\n").length).toBe(linesAfterWrite);
    expect(fs.readFileSync(file, "utf-8").trim().split("\n").length).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("enforces a token budget and reports it in blockReason", () => {
    const l = new Ledger({ budget: { tokens: 100 } });
    expect(l.exceeded()).toBe(false);
    l.add({ input: 80, output: 30 });
    expect(l.exceeded()).toBe(true);
    expect(l.blockReason()).toContain("token budget");
  });

  it("purge clears memory and deletes the event file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-ledger-"));
    const file = path.join(dir, "ledger.jsonl");
    const l = new Ledger({ file, budget: { usd: 1 } });
    l.add({ cost: 0.5 });
    expect(fs.existsSync(file)).toBe(true);
    l.purge();
    expect(l.snapshot().cost).toBe(0);
    expect(fs.existsSync(file)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("skips corrupt lines and survives a missing file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-ledger-"));
    const file = path.join(dir, "ledger.jsonl");
    fs.writeFileSync(file, '{"cost":0.5,"agent":"a"}\nNOT JSON AT ALL\n{"cost":1}\n');
    const l = new Ledger({ file });
    expect(l.snapshot().cost).toBeCloseTo(1.5, 5);
    expect(new Ledger({ file: path.join(dir, "missing.jsonl") }).snapshot().cost).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the legacy numeric constructor working", () => {
    const l = new Ledger(2);
    l.add({ cost: 2 });
    expect(l.exceeded()).toBe(true);
    expect(l.blockReason()).toContain("USD");
  });
});
