import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as GitHubAppInstallationAuth from "@t3tools/source-control-github/server/appInstallationAuth";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as PullRequestProviderRegistry from "../pullRequest/PullRequestProviderRegistry.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

export const PullRequestActorResultFields = {
  actor: Schema.optional(Schema.String).annotate({
    description:
      "GitHub account that acted (opener or reviewer App bot login, or personal login), when known.",
  }),
};

export const PULL_REQUEST_REVIEW_DESCRIPTION =
  "Review a PR (approve, request changes, comment), optional line comments (reviewer App). Approving needs expectedHeadSha (from pull_request_read); refuses if head moved.";

export const PULL_REQUEST_MERGE_DESCRIPTION =
  "Merge a PR as opener App. Copy expectedHeadSha from pull_request_read headSha. Set settleThread false for work left, questions or a keep-open request, true when done.";

export interface GitHubRepositoryTarget {
  readonly host: string;
  readonly repository: string;
}

export function projectGitHubTarget(
  project: OrchestrationProjectShell | undefined,
): GitHubRepositoryTarget | undefined {
  const identity = project?.repositoryIdentity;
  if (identity == null || identity.provider !== "github") return undefined;
  const host = sourceControlDefinitions.changeRequestHost(identity, identity.provider);
  const repository = sourceControlDefinitions.repositorySelector(identity);
  if (!host || !repository) return undefined;
  return { host, repository };
}

const resolvePersonalActor = Effect.fn("GitHubAgentPrRouting.resolvePersonalActor")(function* (
  host: string,
  cwd: string | undefined,
): Effect.fn.Return<string | undefined> {
  const registry = yield* Effect.serviceOption(
    PullRequestProviderRegistry.PullRequestProviderRegistry,
  );
  if (Option.isNone(registry)) return undefined;
  const github = yield* registry.value.get(SourceControlProviderKind.make("github"));
  if (github?.getRoutingIdentity === undefined) return undefined;
  const identity = yield* github.getRoutingIdentity({ cwd: cwd ?? ".", host }).pipe(Effect.option);
  return Option.isSome(identity) ? identity.value.viewer : undefined;
});

/**
 * Route a GitHub read tool call through the configured App installation credential when
 * available, falling back to the personal credential on unlisted owners, 404, or mint failure.
 */
export const withGitHubAgentRead = Effect.fn("GitHubAgentPrRouting.withGitHubAgentRead")(function* <
  A,
  E,
  R,
>(target: GitHubRepositoryTarget | undefined, effect: Effect.Effect<A, E, R>) {
  if (target === undefined) return yield* effect;
  const auth = yield* Effect.serviceOption(GitHubAppInstallationAuth.GitHubAppInstallationAuth);
  if (Option.isNone(auth)) return yield* effect;
  const decision = yield* auth.value
    .resolve({ host: target.host, repository: target.repository, access: "read" })
    .pipe(
      Effect.orElseSucceed((): GitHubAppInstallationAuth.GitHubAppRoutingDecision => ({
        mode: "personal",
        configured: true,
      })),
    );
  if (decision.mode !== "app") return yield* effect;
  return yield* effect.pipe(
    Effect.provideService(GitHubAppInstallationAuth.PinnedGitHubCredential, {
      host: decision.host,
      token: decision.token,
      credentialFingerprint: decision.fingerprint,
      source: "app",
    }),
  );
});

export interface GitHubAgentWriteOutcome<A> {
  readonly value: A;
  readonly actor: string | undefined;
  readonly decision: GitHubAppInstallationAuth.GitHubAppRoutingDecision | undefined;
}

export interface GitHubAgentWriteAppInfo {
  readonly role: GitHubAppInstallationAuth.GitHubAppRole;
  readonly appId: string;
  readonly appName?: string | undefined;
  readonly appSlug: string;
  readonly actor: string;
  readonly repository: string;
}

const STEP_LABELS: Record<string, string> = {
  getViewerPermissions: "checking viewer permissions (getViewerPermissions)",
  getChangeRequestHeadSha: "verifying PR head SHA (getChangeRequestHeadSha)",
  getChangeRequest: "reading PR details (getChangeRequest)",
  getDiff: "reading PR diff (getDiff)",
  submitReview: "submitting PR review (submitReview)",
  runAction: "running PR action (runAction)",
  comment: "posting PR comment (comment)",
  replyToThread: "replying to review thread (replyToThread)",
  setThreadResolution: "updating review thread resolution (setThreadResolution)",
  updateChangeRequest: "updating PR (updateChangeRequest)",
  setLabels: "updating PR labels (setLabels)",
  setReviewerRequest: "updating PR reviewers (setReviewerRequest)",
  listReviewerCandidates: "reading reviewer candidates (listReviewerCandidates)",
  rerunChecks: "rerunning CI checks (rerunChecks)",
  getChangeRequestSummary: "reading PR summary (getChangeRequestSummary)",
  getChangeRequestStack: "reading PR stack (getChangeRequestStack)",
};

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null;
}

function extractAppWriteFailure(root: unknown): {
  readonly providerOperation: string | null;
  readonly operationError: { readonly operation: string; readonly detail: string } | null;
  readonly fallbackDetail: string | null;
} {
  const seen = new Set<object>();
  let current: unknown = root;
  let providerOperation: string | null = null;
  let operationError: { readonly operation: string; readonly detail: string } | null = null;
  let fallbackDetail: string | null = null;

  for (let depth = 0; depth < 8 && isRecord(current) && !seen.has(current); depth += 1) {
    seen.add(current);
    const tag = typeof current["_tag"] === "string" ? current["_tag"] : null;
    const detail = typeof current["detail"] === "string" ? current["detail"] : null;
    const message = typeof current["message"] === "string" ? current["message"] : null;
    if (fallbackDetail === null) {
      fallbackDetail = detail ?? message;
    }
    const operation = typeof current["operation"] === "string" ? current["operation"] : null;
    if (tag === "PullRequestProviderError" && operation !== null && providerOperation === null) {
      providerOperation = operation;
    }
    if (
      tag === "PullRequestOperationError" &&
      operation !== null &&
      detail !== null &&
      operationError === null
    ) {
      operationError = { operation, detail };
    }
    current = current["cause"];
  }

  if (fallbackDetail === null && typeof root === "string") {
    fallbackDetail = root;
  }

  return { providerOperation, operationError, fallbackDetail };
}

/**
 * Attribute a pull-request tool failure to the acting GitHub App and failing step so callers
 * do not mistake a read/metadata/head-pin failure for missing write permission.
 */
export function formatAppWriteErrorDetail(error: unknown, app: GitHubAgentWriteAppInfo): string {
  const { providerOperation, operationError, fallbackDetail } = extractAppWriteFailure(error);
  const detail = (operationError?.detail ?? fallbackDetail ?? String(error)).trim();
  const appPrefix =
    app.role === "reviewer"
      ? `GitHub reviewer App ${app.actor} (App ${app.appId})`
      : `GitHub App ${app.actor} (App ${app.appId})`;
  if (detail.startsWith(appPrefix)) return detail;

  let stepLabel: string | null = null;
  if (providerOperation !== null) {
    stepLabel = STEP_LABELS[providerOperation] ?? providerOperation;
  } else if (operationError !== null) {
    stepLabel = operationError.detail.startsWith("The head is now ")
      ? "verifying PR head SHA (pinnedHead)"
      : (STEP_LABELS[operationError.operation] ?? operationError.operation);
  }

  return stepLabel !== null
    ? `${appPrefix} failed while ${stepLabel}: ${detail}`
    : `${appPrefix}: ${detail}`;
}

/**
 * Route a GitHub write tool call through the configured App installation credential
 * (using the entry's `reviewer` App when `role === "reviewer"` and configured).
 * Fails closed on configuration, key, or mint errors for mapped/installed repos; never
 * silently falls back to the opener App or personal credential.
 */
export const withGitHubAgentWrite = Effect.fn("GitHubAgentPrRouting.withGitHubAgentWrite")(
  function* <A, E, R, E2>(
    target: GitHubRepositoryTarget | undefined,
    options: {
      readonly cwd?: string | undefined;
      readonly role?: GitHubAppInstallationAuth.GitHubAppRole | undefined;
      readonly mapAuthError: (error: GitHubAppInstallationAuth.GitHubAppInstallationError) => E2;
      readonly mapAppError?: ((error: E, app: GitHubAgentWriteAppInfo) => E) | undefined;
    },
    effect: Effect.Effect<A, E, R>,
  ): Effect.fn.Return<GitHubAgentWriteOutcome<A>, E | E2, R> {
    if (target === undefined) {
      return { value: yield* effect, actor: undefined, decision: undefined };
    }
    const auth = yield* Effect.serviceOption(GitHubAppInstallationAuth.GitHubAppInstallationAuth);
    if (Option.isNone(auth)) {
      return { value: yield* effect, actor: undefined, decision: undefined };
    }
    const role: GitHubAppInstallationAuth.GitHubAppRole = options.role ?? "opener";
    const decision = yield* auth.value
      .resolve({
        host: target.host,
        repository: target.repository,
        access: "write",
        ...(options.role === undefined ? {} : { role: options.role }),
      })
      .pipe(Effect.mapError(options.mapAuthError));
    if (decision.mode === "app") {
      const appInfo: GitHubAgentWriteAppInfo = {
        role,
        appId: decision.appId,
        ...(decision.appName === undefined ? {} : { appName: decision.appName }),
        appSlug: decision.appSlug,
        actor: decision.actor,
        repository: target.repository,
      };
      const guardedEffect =
        options.mapAppError === undefined
          ? effect
          : effect.pipe(Effect.mapError((error) => options.mapAppError!(error, appInfo)));
      const value = yield* guardedEffect.pipe(
        Effect.provideService(GitHubAppInstallationAuth.PinnedGitHubCredential, {
          host: decision.host,
          token: decision.token,
          credentialFingerprint: decision.fingerprint,
          source: "app",
        }),
      );
      return { value, actor: decision.actor, decision };
    }
    const value = yield* effect;
    const personalLogin = decision.configured
      ? ((yield* resolvePersonalActor(target.host, options.cwd)) ?? "personal")
      : yield* resolvePersonalActor(target.host, options.cwd);
    return { value, actor: personalLogin, decision };
  },
);
