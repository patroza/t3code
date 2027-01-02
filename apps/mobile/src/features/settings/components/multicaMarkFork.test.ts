import { describe, expect, it } from "vite-plus/test";

import { FORK_TRACKER_MARKS } from "./multicaMarkFork.ts";

describe("Multica mobile tracker mark", () => {
  it("provides a vector mark for the multica tracker", () => {
    expect(FORK_TRACKER_MARKS.multica).toBeDefined();
    expect(FORK_TRACKER_MARKS.multica?.box).toBeGreaterThan(0);
    expect(FORK_TRACKER_MARKS.multica?.path.length).toBeGreaterThan(0);
  });
});
