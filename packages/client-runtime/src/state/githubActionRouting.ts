import { GitHubActionToken } from "../platform/githubActionToken.ts";
import type * as Redacted from "effect/Redacted";
import { msg } from "gt-i18n";
import { translatableMessage } from "../errors/translatable.ts";
import { githubViewerReads } from "@t3tools/contracts/githubActionRpc";
import type { PullRequestRef, PullRequestDetail } from "@t3tools/contracts/pullRequest";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { currentSession, requestInSession, EnvironmentRpcUnavailableError } from "../rpc/client.ts";
const encodeKey = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.NullOr(Schema.String))),
);
export const personalReads = new Set<string>(githubViewerReads);
export const githubActionCredential = Effect.fnUntraced(function* (ref: PullRequestRef) {
  if (ref.host !== undefined && ref.host.toLowerCase() !== "github.com") return null;
  const store = yield* GitHubActionToken;
  if (!store) return null;
  const origin = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const token = yield* store.read.pipe(
    Effect.mapError(
      () =>
        new EnvironmentRpcUnavailableError({
          environmentId: origin.target.environmentId,
          ...translatableMessage(msg("Could not read the GitHub token on this device.")),
        }),
    ),
  );
  if (!token) return null;
  const session = yield* currentSession();
  if (ref.host === undefined) {
    const summary = yield* requestInSession(session, WS_METHODS.pullRequestsSummary, ref);
    if (summary.provider !== "github" || !summary.url.startsWith("https://github.com/"))
      return null;
  }
  const supported = yield* session.initialConfig.pipe(
    Effect.map((config) => config.environment.capabilities.githubActionToken === true),
    Effect.orElseSucceed(() => false),
  );
  if (!supported)
    return yield* new EnvironmentRpcUnavailableError({
      environmentId: origin.target.environmentId,
      ...translatableMessage(
        msg("Update this server to use a personal GitHub token for PR actions."),
      ),
    });
  // Dispatch on the same connection that advertised support, even during a reconnect.
  return { session, fields: { githubActionToken: token, host: "github.com" } };
});

// The panel polls detail for branch and CI changes. Only refresh the personal controls when
// the PR changes, a write completes, or the client changes its token.
type Controls = Pick<PullRequestDetail, "viewer" | "viewerPermissions" | "mergeCapabilities">;
export const permissions = new WeakMap<Redacted.Redacted<string>, Map<string, Controls>>();
export const withGitHubActionPermissions = Effect.fnUntraced(function* (
  ref: PullRequestRef,
  detail: PullRequestDetail,
) {
  if (detail.provider !== "github" || !detail.url.startsWith("https://github.com/")) return detail;
  const origin = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const key = encodeKey([
    origin.target.environmentId,
    detail.url,
    detail.headSha ?? null,
    detail.state,
    String(detail.isDraft),
    String(detail.autoMergeEnabled),
    detail.mergeability,
  ]);
  const store = yield* GitHubActionToken;
  const previous = store ? yield* store.cached.pipe(Effect.orElseSucceed(() => null)) : null;
  const known = previous && permissions.get(previous)?.get(key);
  if (known) return { ...detail, ...known };
  const credential = yield* githubActionCredential({ ...ref, host: "github.com" });
  if (!credential)
    return detail.viewerPermissions.adminMerge
      ? { ...detail, viewerPermissions: { ...detail.viewerPermissions, adminMerge: false } }
      : detail;
  const { githubActionToken } = credential.fields;
  const cache = permissions.get(githubActionToken) ?? new Map<string, Controls>();
  const cached = cache.get(key);
  if (cached) return { ...detail, ...cached };
  const { viewer, viewerPermissions, mergeCapabilities } = yield* requestInSession(
    credential.session,
    WS_METHODS.pullRequestsDetail,
    { ...ref, ...credential.fields, allowStale: false },
  );
  const controls = { viewer, viewerPermissions, mergeCapabilities };
  if (cache.size >= 64) cache.clear();
  cache.set(key, controls);
  permissions.set(githubActionToken, cache);
  return { ...detail, ...controls };
});
