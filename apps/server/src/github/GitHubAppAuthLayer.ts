/**
 * The GitHub App installation auth agent tools and the pull request providers share. One layer
 * value, so a server build mints and caches installation tokens once.
 */
import * as GitHubAppInstallationAuth from "@t3tools/source-control-github/server/appInstallationAuth";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as GitHubAppConfig from "./GitHubAppConfig.ts";

export const appAuthLayer = GitHubAppInstallationAuth.layer.pipe(
  Layer.provide(
    Layer.effect(
      GitHubAppInstallationAuth.GitHubAppInstallationAuthConfig,
      Effect.map(
        GitHubAppConfig.GitHubAppConfig,
        (config) => config.agentAuth ?? { mode: "disabled" as const },
      ),
    ),
  ),
  Layer.provide(GitHubAppConfig.layer),
);
