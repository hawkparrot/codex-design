import { describe, expect, it, vi } from "vitest";
import { runWithDeadline } from "../../src/verifier.js";

describe("runWithDeadline", () => {
  it("returns a timeout outcome for a promise that never settles", async () => {
    vi.useFakeTimers();
    try {
      const pending = runWithDeadline(new Promise<never>(() => undefined), 100);
      await vi.advanceTimersByTimeAsync(101);
      await expect(pending).resolves.toEqual({ completed: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns the completed value and clears its deadline", async () => {
    vi.useFakeTimers();
    try {
      const pending = runWithDeadline(Promise.resolve("done"), 100);
      await expect(pending).resolves.toEqual({ completed: true, value: "done" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
