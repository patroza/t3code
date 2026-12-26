/** Fork: ShellStream.ts's hooks for shared/src/pullRequestLinkPatch.ts. */
import type {
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { linkPatch } from "@t3tools/shared/pullRequestLinkPatch";

type PatchedThread = Extract<OrchestrationV2ShellStreamItem, { readonly kind: "thread.patched" }>;

/** Rows with fewer links stay exactly as they were. */
const MIN_LINKS = 20;

const hasManyLinks = ({ pullRequests }: Pick<OrchestrationV2ThreadShell, "pullRequests">) =>
  (pullRequests?.length ?? 0) >= MIN_LINKS;

/** A whole row is cheaper than a long patch only while it does not repeat hundreds of links. */
export const maxPatchFields = (
  next: OrchestrationV2ThreadShell,
  acceptLinkPatches: boolean | undefined,
): number | undefined =>
  acceptLinkPatches === true && hasManyLinks(next) ? Number.POSITIVE_INFINITY : undefined;

export function patchedThread(
  item: PatchedThread,
  previous: OrchestrationV2ThreadShell,
  acceptLinkPatches: boolean | undefined,
  same: (left: ThreadPullRequestLink, right: ThreadPullRequestLink) => boolean,
): PatchedThread {
  const { pullRequests, ...patch } = item.patch;
  if (acceptLinkPatches !== true || pullRequests === undefined || !hasManyLinks({ pullRequests })) {
    return item;
  }
  const changedPullRequests = linkPatch(previous.pullRequests ?? [], pullRequests, same);
  return changedPullRequests === null ? item : { ...item, patch, changedPullRequests };
}
