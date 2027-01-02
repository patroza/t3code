import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import type { StandaloneIssueTrackerApi } from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";
import {
  MULTICA_HOST,
  MULTICA_ISSUE_IDENTIFIER_PATTERN,
  canonicalMulticaAppHost,
} from "@t3tools/issue-tracker-multica/shared/issueUrl";

import type * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import type * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

/** Fork-only standalone issue trackers registered beside upstream Linear and Jira. */
export const FORK_STANDALONE_TRACKERS = [
  [IssueTrackerKind.make("multica"), () => import("@t3tools/issue-tracker-multica/server/driver")],
] as const;

type SelfHostedMulticaTracker = StandaloneIssueTrackerApi & {
  readonly knownAppHosts?: ReadonlySet<string>;
  readonly resolveSelfHostedIssueUrl?: (
    url: URL,
  ) => Effect.Effect<ReturnType<StandaloneIssueTrackerApi["parseIssueUrl"]>>;
};

const WORKSPACE_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function hasMulticaIssuePathShape(url: URL): boolean {
  const segments = url.pathname.replace(/\/+$/u, "").split("/");
  if (segments.length !== 4) return false;
  const [, slug, resource, key] = segments;
  return (
    slug !== undefined &&
    WORKSPACE_SLUG_PATTERN.test(slug) &&
    resource === "issues" &&
    key !== undefined &&
    MULTICA_ISSUE_IDENTIFIER_PATTERN.test(key)
  );
}

/**
 * Cold-start discovery for self-hosted Multica links (split-origin primary and secondary accounts).
 * Only checks accounts that actually have stored Multica credentials and resolves `/api/config`
 * (never `/api/issues/<key>`) before matching the URL host, so unrelated hosts are never probed.
 */
export const discoverForkStandaloneIssueUrl = Effect.fn(
  "standaloneTrackersFork.discoverForkStandaloneIssueUrl",
)(function* (
  rawUrl: string,
  trackers: ReadonlyArray<StandaloneIssueTrackerApi>,
  bindings: IssueTrackerBindings.IssueTrackerBindingsRepository["Service"],
) {
  const parsedUrl = URL.parse(rawUrl);
  if (parsedUrl === null || !hasMulticaIssuePathShape(parsedUrl)) return null;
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
      return { api: multica, tracker: multica.kind, link };
    }
  }
  return null;
});

/**
 * Non-blocking read of already-known self-hosted Multica app hosts to advertise on ServerConfig
 * so cold clients recognize self-hosted Multica links without probing unrelated hosts.
 */
export const forkMulticaAppHosts = (
  registryTag: typeof IssueTrackerRegistry.IssueTrackerRegistry,
) =>
  Effect.serviceOption(registryTag).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed({}),
        onSome: (registry) =>
          registry.get(IssueTrackerKind.make("multica")).pipe(
            Effect.map((tracker) => {
              const known = (tracker as SelfHostedMulticaTracker | null)?.knownAppHosts;
              if (known === undefined) return {};
              const hosts = [...known]
                .map(canonicalMulticaAppHost)
                .filter((host) => host.length > 0 && host !== MULTICA_HOST);
              return hosts.length === 0 ? {} : { multicaAppHosts: hosts };
            }),
            Effect.orElseSucceed(() => ({})),
          ),
      }),
    ),
  );
