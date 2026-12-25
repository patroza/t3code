import { expect, it } from "vite-plus/test";

import { toPullRequestSummary } from "./gitHubPullRequestJson.ts";
import { PullRequestSummaryWithStacks } from "./pullRequestBatches.graphql.ts";

const summary = (pr: { readonly state?: "OPEN" | "MERGED"; readonly mergeStateStatus?: string }) =>
  toPullRequestSummary({
    number: 1,
    title: "Free shipping",
    url: "https://github.com/acme/shop/pull/1",
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    reviewDecision: null,
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    updatedAt: "2026-12-24T00:00:00Z",
    mergedAt: null,
    closedAt: null,
    headRefName: "shipping",
    baseRefName: "main",
    author: null,
    commits: { nodes: [] },
    latestReviews: null,
    latestOpinionatedReviews: null,
    ...pr,
  });

it("carries GitHub's own word on whether a pull request can merge", () => {
  expect(JSON.stringify(PullRequestSummaryWithStacks)).toContain("mergeStateStatus");
  expect(summary({ mergeStateStatus: "CLEAN" }).mergeAllowed).toBe(true);
  expect(summary({ mergeStateStatus: "BLOCKED" }).mergeAllowed).toBe(false);
  expect(summary({ mergeStateStatus: "BEHIND" }).mergeAllowed).toBe(false);
  for (const unsaid of [
    {},
    { mergeStateStatus: "UNKNOWN" },
    { state: "MERGED", mergeStateStatus: "CLEAN" },
  ] as const) {
    expect(summary(unsaid)).not.toHaveProperty("mergeAllowed");
  }
});
