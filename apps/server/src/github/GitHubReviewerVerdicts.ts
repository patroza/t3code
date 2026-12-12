import { SourceControlProviderKind } from "@t3tools/contracts";
import * as GitHubAppInstallationAuth from "@t3tools/source-control-github/server/appInstallationAuth";
import {
  PullRequestProviderError,
  type ProviderRepositoryRef,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Effect from "effect/Effect";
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

/**
 * Fork: the panel's reviews come from the repository's reviewer App, as the agent's
 * `pull_request_review` does. Verdicts are read as that App, so an opener App's own PR can still be
 * approved; everything else keeps the opener's credential.
 */
export function withReviewerVerdicts(
  api: PullRequestProviderApi,
  auth: Auth,
): PullRequestProviderApi {
  const reviewerOf = (input: ProviderRepositoryRef, access: "read" | "write") =>
    hasReviewer(auth.config, input.repository)
      ? auth
          .resolve({ host: input.host, repository: input.repository, access, role: "reviewer" })
          .pipe(
            Effect.map((decision) =>
              decision.mode === "app" ? Option.some(decision) : Option.none<AppDecision>(),
            ),
          )
      : Effect.succeed(Option.none<AppDecision>());

  const reviewerVerdicts = (input: ProviderRepositoryRef & { readonly number: number }) =>
    reviewerOf(input, "read").pipe(
      Effect.catch((error) =>
        Effect.logWarning("Reviewer App unavailable; verdicts stay the opener's", {
          repository: input.repository,
          detail: error.detail,
        }).pipe(Effect.as(Option.none<AppDecision>())),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeedNone,
          onSome: (decision) =>
            pinned(
              decision,
              api.getViewerPermissions({ ...input, includeUpdateBranch: false }),
            ).pipe(
              Effect.map((permissions) =>
                Option.some({ verdicts: permissions.verdicts, verdictsAs: decision.actor }),
              ),
            ),
        }),
      ),
    );

  return {
    ...api,
    getViewerPermissions: (input) =>
      Effect.all([api.getViewerPermissions(input), reviewerVerdicts(input)], {
        concurrency: 2,
      }).pipe(
        Effect.map(([permissions, reviewer]) =>
          Option.isNone(reviewer) ? permissions : { ...permissions, ...reviewer.value },
        ),
      ),
    getChangeRequest: (input) =>
      Effect.all([api.getChangeRequest(input), reviewerVerdicts(input)], { concurrency: 2 }).pipe(
        Effect.map(([detail, reviewer]) =>
          Option.isNone(reviewer)
            ? detail
            : { ...detail, viewerPermissions: { ...detail.viewerPermissions, ...reviewer.value } },
        ),
      ),
    submitReview: (input) =>
      reviewerOf(input, "write").pipe(
        Effect.mapError(
          (error) =>
            new PullRequestProviderError({
              provider: SourceControlProviderKind.make("github"),
              operation: "submitReview",
              reason: "unauthenticated",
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
  };
}
