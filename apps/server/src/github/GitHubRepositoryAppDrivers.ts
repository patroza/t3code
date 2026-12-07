import type { SourceControlProviderKind } from "@t3tools/contracts";
import type { SourceControlDriverInstance } from "@t3tools/source-control-core/server/driver";
import { repositoryAppScoping } from "@t3tools/source-control-github/server/appInstallationAuth";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/**
 * Fork: every reader of a driver (the pull request panel, thread branch lookups, create) gets the
 * GitHub driver with calls scoped to the App installation token of the repository they work on.
 */
export const withRepositoryAppCredentials = Effect.fn(
  "GitHubRepositoryAppDrivers.withRepositoryAppCredentials",
)(function* (kind: SourceControlProviderKind, instance: SourceControlDriverInstance) {
  if (kind !== "github") return instance;
  const scoping = yield* repositoryAppScoping;
  if (Option.isNone(scoping)) return instance;
  const scoped = scoping.value;
  return {
    ...instance,
    sourceControl: scoped(instance.sourceControl),
    pullRequests: instance.pullRequests === null ? null : scoped(instance.pullRequests),
  };
});
