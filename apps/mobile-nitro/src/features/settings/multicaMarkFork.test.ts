import { describe, expect, it } from "vite-plus/test";

import { FORK_TRACKER_MARKS } from "./multicaMarkFork.ts";

describe("Multica mobile-nitro tracker mark", () => {
  it("provides a tinted SVG mark for tracker-multica", () => {
    const mark = FORK_TRACKER_MARKS["tracker-multica"];
    expect(mark).toBeDefined();
    expect(mark?.tinted).toBe(true);
    expect(mark?.image).toBeDefined();
  });
});
