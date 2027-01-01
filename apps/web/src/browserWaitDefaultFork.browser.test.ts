import { describe, expect, it, vi } from "vite-plus/test";

describe("browserWaitDefaultFork", () => {
  it("waits past Vitest's 1 s default when no timeout is passed", async () => {
    let ready = false;
    const timer = window.setTimeout(() => {
      ready = true;
    }, 1_500);
    try {
      await vi.waitFor(() => {
        expect(ready).toBe(true);
      });
    } finally {
      window.clearTimeout(timer);
    }

    let untilReady = false;
    const untilTimer = window.setTimeout(() => {
      untilReady = true;
    }, 1_500);
    try {
      await expect(vi.waitUntil(() => untilReady)).resolves.toBe(true);
    } finally {
      window.clearTimeout(untilTimer);
    }
  });

  it("keeps explicit short timeouts unchanged (numeric and options object)", async () => {
    await expect(
      vi.waitFor(() => {
        throw new Error("still waiting");
      }, 150),
    ).rejects.toThrow("still waiting");

    await expect(
      vi.waitFor(
        () => {
          throw new Error("still waiting opts");
        },
        { timeout: 150 },
      ),
    ).rejects.toThrow("still waiting opts");

    await expect(vi.waitUntil(() => false, 150)).rejects.toThrow(/Timed out in waitUntil/);
  });

  it("still fails when a condition never becomes true under the default timeout", async () => {
    await expect(
      vi.waitFor(() => {
        throw new Error("never true");
      }),
    ).rejects.toThrow("never true");
  });
});
