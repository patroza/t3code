/** Fork: shellReducer.ts's hook for a row patch that holds only the changed pull requests. */
import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellPatch,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { applyLinkPatch } from "@t3tools/shared/pullRequestLinkPatch";

export const wholeShellPatch = (
  previous: OrchestrationV2ThreadShell,
  event: {
    readonly patch: OrchestrationV2ThreadShellPatch;
    readonly changedPullRequests?: ReadonlyArray<ThreadPullRequestLink>;
  },
): OrchestrationV2ThreadShellPatch =>
  event.changedPullRequests === undefined
    ? event.patch
    : {
        ...event.patch,
        pullRequests: applyLinkPatch(previous.pullRequests ?? [], event.changedPullRequests),
      };
