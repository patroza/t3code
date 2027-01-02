import { describe, expect, it } from "vite-plus/test";
import { IssueTrackerKind } from "@t3tools/contracts/issue";

import { FORK_STANDALONE_TRACKERS } from "./standaloneTrackersFork.ts";

describe("FORK_STANDALONE_TRACKERS", () => {
  it("registers the multica standalone issue tracker driver", async () => {
    const entry = FORK_STANDALONE_TRACKERS.find(
      ([kind]) => kind === IssueTrackerKind.make("multica"),
    );
    expect(entry).toBeDefined();
    const driver = await entry![1]();
    expect(driver.make).toBeDefined();
  });
});
