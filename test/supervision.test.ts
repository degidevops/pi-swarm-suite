import { describe, expect, it, vi } from "vitest";
import { makeWakeCoalescer, buildInspectionPacket } from "../src/core/supervision.ts";

describe("makeWakeCoalescer", () => {
  it("lets the first wake per kind through, then coalesces within the cooldown window", () => {
    vi.useFakeTimers();
    try {
      const allow = makeWakeCoalescer(30_000);
      expect(allow("task_completed")).toBe(true); // first → wake
      expect(allow("task_completed")).toBe(false); // burst → coalesced
      expect(allow("plan_ready")).toBe(true); // different kind is independent
      expect(allow("plan_ready")).toBe(false);
      vi.advanceTimersByTime(30_000);
      expect(allow("task_completed")).toBe(true); // window elapsed → wake again
    } finally {
      vi.useRealTimers();
    }
  });

  it("cooldown <= 0 disables coalescing (every event is allowed)", () => {
    const allow = makeWakeCoalescer(0);
    expect(allow("x")).toBe(true);
    expect(allow("x")).toBe(true);
    expect(allow("x")).toBe(true);
  });

  it("tracks each kind on its own clock", () => {

    vi.useFakeTimers();
    try {
      const allow = makeWakeCoalescer(10_000);
      expect(allow("a")).toBe(true);
      vi.advanceTimersByTime(6_000);
      expect(allow("b")).toBe(true); // b first seen → wake
      vi.advanceTimersByTime(5_000); // a is now 11s old, b is 5s old
      expect(allow("a")).toBe(true); // a window elapsed
      expect(allow("b")).toBe(false); // b still within its window
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("buildInspectionPacket", () => {
  it("returns just the summary when there is no diff", () => {
    expect(buildInspectionPacket("task 1 done", undefined)).toBe("task 1 done");
    expect(buildInspectionPacket("task 1 done", "   ")).toBe("task 1 done");
  });

  it("appends the diff under the summary when it fits", () => {
    expect(buildInspectionPacket("done", "diff body", 100)).toBe("done\n\ndiff body");
  });

  it("truncates an over-budget diff, keeps the summary, and stays within the cap", () => {
    const out = buildInspectionPacket("done", "x".repeat(500), 100);
    expect(out.startsWith("done\n\n")).toBe(true);
    expect(out).toContain("(diff truncated");
    expect(out.length).toBeLessThanOrEqual(100);
  });

  it("falls back to the summary when the cap cannot fit any diff", () => {
    expect(buildInspectionPacket("a very long summary here", "diff", 5)).toBe("a very long summary here");
  });
});