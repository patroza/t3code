import { describe, expect, it } from "vite-plus/test";

import { issueTrackerPresentation } from "./issuePresentation.tsx";
import { FORK_TRACKER_ICONS, MulticaIcon } from "./multicaIconFork.tsx";

describe("Multica web tracker presentation", () => {
  it("exposes Multica presentation and settings icon", () => {
    expect(issueTrackerPresentation("multica")).toEqual({
      providerName: "Multica",
      Icon: MulticaIcon,
    });
    expect(FORK_TRACKER_ICONS.multica).toBe(MulticaIcon);
  });
});
