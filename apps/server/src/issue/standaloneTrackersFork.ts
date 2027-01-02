import * as Effect from "effect/Effect";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import type { StandaloneIssueTrackerApi } from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";
import {
  parseMulticaIssueCandidateUrl,
  parseMulticaIssueUrl,
} from "@t3tools/issue-tracker-multica/shared/issueUrl";

import type * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";

/** Fork-only standalone issue trackers registered beside upstream Linear and Jira. */
export const FORK_STANDALONE_TRACKERS = [
  [IssueTrackerKind.make("multica"), () => import("@t3tools/issue-tracker-multica/server/driver")],
] as const;

type SelfHostedMulticaTracker = StandaloneIssueTrackerApi & {
  readonly resolveSelfHostedIssueUrl?: (
    url: URL,
  ) => Effect.Effect<ReturnType<StandaloneIssueTrackerApi["parseIssueUrl"]>>;
};

/**
 * Per-call view of a Multica tracker that accepts one already-verified self-hosted workspace host
 * during `IssueService.resolveUrl`'s canonical URL check without mutating any global host cache.
 */
function withVerifiedSelfHostedHost(
  tracker: StandaloneIssueTrackerApi,
  verifiedWorkspaceHost: string,
): StandaloneIssueTrackerApi {
  return {
    ...tracker,
    parseIssueUrl: (url) => parseMulticaIssueUrl(url, [verifiedWorkspaceHost]),
  };
}

/**
 * Cold-start discovery for self-hosted Multica links (split-origin primary and secondary accounts).
 * Only checks accounts that actually have live stored Multica credentials and resolves `/api/config`
 * (never `/api/issues/<key>`) before matching the URL host, so unrelated hosts and disconnected
 * accounts are never claimed.
 */
export const discoverForkStandaloneIssueUrl = Effect.fn(
  "standaloneTrackersFork.discoverForkStandaloneIssueUrl",
)(function* (
  rawUrl: string,
  trackers: ReadonlyArray<StandaloneIssueTrackerApi>,
  bindings: IssueTrackerBindings.IssueTrackerBindingsRepository["Service"],
) {
  const parsedUrl = URL.parse(rawUrl);
  if (parsedUrl === null || parseMulticaIssueCandidateUrl(parsedUrl) === null) return null;
  const multica = trackers.find(
    (tracker): tracker is SelfHostedMulticaTracker =>
      tracker.kind === IssueTrackerKind.make("multica") &&
      typeof (tracker as SelfHostedMulticaTracker).resolveSelfHostedIssueUrl === "function",
  );
  if (multica?.resolveSelfHostedIssueUrl === undefined) return null;

  const savedAccounts = yield* bindings.listAccounts.pipe(Effect.orElseSucceed(() => []));
  const candidateAccounts: ReadonlyArray<(typeof savedAccounts)[number]["accountId"] | null> = [
    null,
    ...savedAccounts
      .filter((account) => account.tracker === multica.kind)
      .map((account) => account.accountId),
  ];

  for (const accountId of candidateAccounts) {
    const link = yield* multica
      .resolveSelfHostedIssueUrl(parsedUrl)
      .pipe(Effect.provideService(IssueTrackerHost.IssueTrackerAccount, accountId));
    if (link !== null) {
      return {
        api: withVerifiedSelfHostedHost(multica, link.workspace),
        tracker: multica.kind,
        link,
      };
    }
  }
  return null;
});
