import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import {
  legacyThreadPullRequestKey,
  threadPullRequestKeysEqual,
} from "../sourceControl/threadPullRequests.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";

/**
 * An open pull request that belongs to this delegated thread itself (created, manually linked,
 * review target, or matching the thread's branch PR) holds automatic settlement even when no
 * watch is active. Background/context links (`source: "agent"` without `reviewTarget` or branch
 * match, or `"stack"` / `"stack-dismissed"`) do not.
 */
export function delegatedThreadHasOpenOwnedPullRequest(
  thread: Pick<ProjectionStore.ProjectionSettlementCandidate, "pullRequests" | "branchPullRequest">,
): boolean {
  const links = visibleThreadPullRequests(thread.pullRequests ?? []);
  if (links.length === 0) return false;
  const branch = thread.branchPullRequest && legacyThreadPullRequestKey(thread.branchPullRequest);
  return links.some((link) => {
    const isOwned =
      link.source === "created" ||
      link.source === "manual" ||
      link.reviewTarget === true ||
      (branch != null && threadPullRequestKeysEqual(link, branch));
    return isOwned && (link.snapshot === null || link.snapshot.state === "open");
  });
}
