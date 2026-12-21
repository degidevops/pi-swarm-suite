import { describe, it, expect } from "vitest";
import { emptyResidentStats, needsRecycle, buildHandover, type ResidentStats } from "../src/core/hygiene.ts";

describe("resident hygiene (N-2)", () => {
  it("needsRecycle returns false when config is undefined (disabled)", () => {
    const stats = { tasks: 100, tokens: 1_000_000 };
    expect(needsRecycle(stats, undefined)).toBe(false);
  });

  it("needsRecycle respects maxTasks threshold", () => {
    const stats = { tasks: 5, tokens: 1000 };
    expect(needsRecycle(stats, { maxTasks: 5 })).toBe(true);
    expect(needsRecycle(stats, { maxTasks: 10 })).toBe(false);
  });

  it("needsRecycle respects maxTokens threshold", () => {
    const stats = { tasks: 2, tokens: 50_000 };
    expect(needsRecycle(stats, { maxTokens: 50_000 })).toBe(true);
    expect(needsRecycle(stats, { maxTokens: 100_000 })).toBe(false);
  });

  it("needsRecycle respects recycleOn mode", () => {
    const stats = { tasks: 10, tokens: 100_000 };
    // Mode "tasks": only check tasks threshold.
    expect(needsRecycle(stats, { maxTasks: 10, maxTokens: 200_000, recycleOn: "tasks" })).toBe(true);
    expect(needsRecycle(stats, { maxTasks: 20, maxTokens: 100_000, recycleOn: "tasks" })).toBe(false);
    // Mode "tokens": only check tokens threshold.
    expect(needsRecycle(stats, { maxTasks: 10, maxTokens: 200_000, recycleOn: "tokens" })).toBe(false);
    expect(needsRecycle(stats, { maxTasks: 20, maxTokens: 100_000, recycleOn: "tokens" })).toBe(true);
    // Mode "both" (default): check both.
    expect(needsRecycle(stats, { maxTasks: 10, maxTokens: 200_000, recycleOn: "both" })).toBe(true);
    expect(needsRecycle(stats, { maxTasks: 20, maxTokens: 100_000, recycleOn: "both" })).toBe(true);
    expect(needsRecycle(stats, { maxTasks: 20, maxTokens: 200_000, recycleOn: "both" })).toBe(false);
  });

  it("buildHandover returns empty string for no outputs", () => {
    expect(buildHandover([])).toBe("");
  });

  it("buildHandover includes all outputs when under maxChars", () => {
    const outputs = ["First task output.", "Second task output."];
    const result = buildHandover(outputs, 4000);
    expect(result).toContain("Handover from previous worker");
    expect(result).toContain("First task output.");
    expect(result).toContain("Second task output.");
    expect(result).toContain("End of handover");
  });

  it("buildHandover truncates when over maxChars, preserving most recent", () => {
    const outputs = [
      "A".repeat(1500),
      "B".repeat(1500),
      "C".repeat(1500),
    ];
    const result = buildHandover(outputs, 2000);
    expect(result.length).toBeLessThanOrEqual(2100); // allow some slack for headers
    expect(result).toContain("earlier turns omitted");
    expect(result).toContain("C".repeat(100)); // most recent output preserved
    expect(result).not.toContain("A".repeat(100)); // oldest output dropped
  });
});