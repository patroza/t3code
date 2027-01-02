import { IssueTrackerKind } from "@t3tools/contracts/issue";

/** Fork-only standalone issue trackers registered beside upstream Linear and Jira. */
export const FORK_STANDALONE_TRACKERS = [
  [IssueTrackerKind.make("multica"), () => import("@t3tools/issue-tracker-multica/server/driver")],
] as const;
