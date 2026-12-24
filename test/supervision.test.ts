import { describe, expect, it, vi } from "vitest";
import { makeWakeCoalescer } from "../src/core/supervision.ts";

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