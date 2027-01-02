import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { SourceControlDriverInstance } from "@t3tools/source-control-core/server/driver";
import * as GitHubAppInstallationAuth from "@t3tools/source-control-github/server/appInstallationAuth";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { withReviewerVerdicts } from "./GitHubReviewerVerdicts.ts";

/**
 * Fork: every reader of a driver (the pull request panel, thread branch lookups, create) gets the
 * GitHub driver with calls scoped to the App installation token of the repository they work on.
 */
export const withRepositoryAppCredentials = Effect.fn(
  "GitHubRepositoryAppDrivers.withRepositoryAppCredentials",
)(function* (kind: SourceControlProviderKind, instance: SourceControlDriverInstance) {
  if (kind !== "github") return instance;
  const scoping = yield* GitHubAppInstallationAuth.repositoryAppScoping;
  if (Option.isNone(scoping)) return instance;
  const scoped = scoping.value;
  const auth = yield* Effect.serviceOption(GitHubAppInstallationAuth.GitHubAppInstallationAuth);
  const pullRequests = instance.pullRequests === null ? null : scoped(instance.pullRequests);
  return {
    ...instance,
    sourceControl: scoped(instance.sourceControl),
    pullRequests:
      pullRequests === null || Option.isNone(auth)
        ? pullRequests
        : yield* withReviewerVerdicts(pullRequests, auth.value),
  };
});
