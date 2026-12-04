import { repositoryAppScoping } from "@t3tools/source-control-github/server/appInstallationAuth";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { SourceControlDriverEntry } from "../sourceControl/builtInDrivers.ts";

/**
 * Fork: every reader of a driver (the pull request panel, thread branch lookups, create) gets the
 * GitHub driver with calls scoped to the App installation token of the repository they work on.
 */
export const withRepositoryAppCredentials = Effect.fn(
  "GitHubRepositoryAppDrivers.withRepositoryAppCredentials",
)(function* (entries: ReadonlyArray<SourceControlDriverEntry>) {
  const scoping = yield* repositoryAppScoping;
  if (Option.isNone(scoping)) return entries;
  const scoped = scoping.value;
  return entries.map((entry): SourceControlDriverEntry =>
    entry.driver.kind !== "github"
      ? entry
      : {
          ...entry,
          instance: {
            ...entry.instance,
            sourceControl: scoped(entry.instance.sourceControl),
            pullRequests:
              entry.instance.pullRequests === null ? null : scoped(entry.instance.pullRequests),
          },
        },
  );
});
