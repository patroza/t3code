import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as GitHubAppInstallationAuth from "@t3tools/source-control-github/server/appInstallationAuth";
import {
  PullRequestProviderError,
  type ProviderRepositoryRef,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

type Auth = GitHubAppInstallationAuth.GitHubAppInstallationAuth["Service"];
type AppDecision = Extract<GitHubAppInstallationAuth.GitHubAppRoutingDecision, { mode: "app" }>;

function hasReviewer(
  config: GitHubAppInstallationAuth.GitHubAppAgentAuthConfig,
  repository: string,
): boolean {
  if (config.mode !== "apps-file") return false;
  const repo = GitHubAppInstallationAuth.parseOwnerAndRepo(repository);
  if (repo === null) return false;
  const entry =
    config.repoMap.get(repo.fullName.toLowerCase()) ??
    config.ownerMap.get(repo.owner.toLowerCase());
  return entry?.reviewer !== undefined;
}

const pinned = <A, E, R>(decision: AppDecision, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(GitHubAppInstallationAuth.PinnedGitHubCredential, {
      host: decision.host,
      token: decision.token,
      credentialFingerprint: decision.fingerprint,
      source: "app",
    }),
  );

// A reviewer App that could not be resolved is not asked again on every panel read for this long.
const UNREACHED_TTL = Duration.minutes(2);

/**
 * Fork: the panel's reviews come from the repository's reviewer App, as the agent's
 * `pull_request_review` does. Verdicts are read as that App, so an opener App's own PR can still be
 * approved; everything else keeps the opener's credential.
 */
export const withReviewerVerdicts = Effect.fn("GitHubReviewerVerdicts.withReviewerVerdicts")(
  function* (api: PullRequestProviderApi, auth: Auth) {
    const resolveReviewer = (host: string, repository: string, access: "read" | "write") =>
      auth
        .resolve({ host, repository, access, role: "reviewer" })
        .pipe(
          Effect.map((decision) =>
            decision.mode === "app" ? Option.some(decision) : Option.none<AppDecision>(),
          ),
        );

    const readers = yield* Cache.makeWith(
      (key: string) => {
        const [host = "", repository = ""] = key.split("\u0000");
        return resolveReviewer(host, repository, "write").pipe(
          Effect.catch((error) =>
            Effect.logWarning("Reviewer App unavailable; verdicts stay the opener's", {
              repository,
              detail: error.detail,
            }).pipe(Effect.as(Option.none<AppDecision>())),
          ),
        );
      },
      {
        capacity: 512,
        // `resolve` caches a minted token until it nears expiry.
        timeToLive: (exit) =>
          Exit.isSuccess(exit) && Option.isSome(exit.value) ? Duration.zero : UNREACHED_TTL,
      },
    );

    const reviewerVerdicts = (input: ProviderRepositoryRef & { readonly number: number }) =>
      hasReviewer(auth.config, input.repository)
        ? Cache.get(readers, `${input.host}\u0000${input.repository}`).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.succeedNone,
                onSome: (decision) =>
                  pinned(
                    decision,
                    api.getViewerPermissions({ ...input, includeUpdateBranch: false }),
                  ).pipe(
                    // GraphQL reports bot authors by slug, without the `[bot]` suffix.
                    Effect.map((permissions) =>
                      Option.some({ verdicts: permissions.verdicts, verdictsAs: decision.appSlug }),
                    ),
                    Effect.catch((error) =>
                      Effect.logWarning("Reviewer App verdicts unavailable", {
                        repository: input.repository,
                        detail: error.detail,
                      }).pipe(Effect.as(Option.none())),
                    ),
                  ),
              }),
            ),
          )
        : Effect.succeedNone;

    const asViewer = <A, E, R>(
      direct: () => Effect.Effect<A, E, R>,
      configured: () => Effect.Effect<A, E, R>,
    ) =>
      Effect.flatMap(GitHubAppInstallationAuth.usesClientPin, (personal) =>
        personal ? direct() : configured(),
      );

    return {
      ...api,
      getViewerPermissions: (input) =>
        asViewer(
          () => api.getViewerPermissions(input),
          () =>
            Effect.all([api.getViewerPermissions(input), reviewerVerdicts(input)], {
              concurrency: 2,
            }).pipe(
              Effect.map(([permissions, reviewer]) =>
                Option.isNone(reviewer) ? permissions : { ...permissions, ...reviewer.value },
              ),
            ),
        ),
      getChangeRequest: (input) =>
        asViewer(
          () => api.getChangeRequest(input),
          () =>
            Effect.all([api.getChangeRequest(input), reviewerVerdicts(input)], {
              concurrency: 2,
            }).pipe(
              Effect.map(([detail, reviewer]) =>
                Option.isNone(reviewer)
                  ? detail
                  : {
                      ...detail,
                      viewerPermissions: { ...detail.viewerPermissions, ...reviewer.value },
                    },
              ),
            ),
        ),
      // Fails closed like the agent's review tool: never posts as the opener when a reviewer is set.
      submitReview: (input) =>
        asViewer(
          () => api.submitReview(input),
          () =>
            (hasReviewer(auth.config, input.repository)
              ? resolveReviewer(input.host, input.repository, "write")
              : Effect.succeedNone
            ).pipe(
              Effect.mapError(
                (error) =>
                  new PullRequestProviderError({
                    provider: SourceControlProviderKind.make("github"),
                    operation: "submitReview",
                    reason: "failed",
                    detail: error.detail,
                    cause: error,
                  }),
              ),
              Effect.flatMap(
                Option.match({
                  onNone: () => api.submitReview(input),
                  onSome: (decision) => pinned(decision, api.submitReview(input)),
                }),
              ),
            ),
        ),
    } satisfies PullRequestProviderApi;
  },
);
