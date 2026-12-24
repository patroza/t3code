// oxlint-disable t3code/no-mock-soup-in-tests -- fork test that predates the mock ban; the stubbed services sit outside the behavior under test
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as GitHubAppAccess from "./GitHubAppAccess.ts";
import * as GitHubAppInstallationAuth from "./GitHubAppInstallationAuth.ts";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import * as GitHubPullRequestProvider from "./GitHubPullRequestProvider.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRest from "./GitHubRest.ts";

const appSignedOut = Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
  enabled: false,
  token: () => Effect.succeedNone,
  invalidate: () => Effect.void,
});

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: string;
}

const makeProviderWithHttp = (
  onRequest: (request: RecordedRequest) => { readonly status?: number; readonly body: unknown },
) => {
  const requests: Array<RecordedRequest> = [];
  const credentials = Layer.succeed(
    GitHubCredentials.GitHubCredentials,
    GitHubCredentials.GitHubCredentials.of({
      get: (host) =>
        Effect.succeed({
          host,
          token: Redacted.make("personal-fallback-unused"),
          source: "gh" as const,
          fingerprint: `${host}:personal`,
        }),
      saved: () => Effect.succeedNone,
      fingerprint: (host, token) => Effect.succeed(`${host}:${token}`),
      invalidate: () => Effect.void,
    }),
  );
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const bodyText =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        const recorded: RecordedRequest = {
          method: request.method,
          url: request.url,
          authorization: request.headers["authorization"],
          body: bodyText,
        };
        requests.push(recorded);
        const answer = onRequest(recorded);
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body),
            {
              status: answer.status ?? 200,
              headers: { "content-type": "application/json" },
            },
          ),
        );
      }),
    ),
  );
  return {
    requests,
    providerEffect: GitHubPullRequestProvider.make.pipe(
      Effect.provide(
        GitHubPullRequestApi.layer.pipe(
          Layer.provideMerge(GitHubAppAccess.layer),
          Layer.provideMerge(
            GitHubRest.layer.pipe(
              Layer.provideMerge(Layer.mergeAll(credentials, http, appSignedOut)),
              Layer.provideMerge(GitHubQuota.layer),
              Layer.provideMerge(SourceControlRateLimit.layer),
            ),
          ),
          Layer.provide(TestSourceControlHost.layer()),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
  };
};

const pinnedReviewerCredential = (token: string, host = "github.com") => ({
  host,
  token: Redacted.make(token),
  credentialFingerprint: `${host}:${token}`,
  source: "app" as const,
});

it.effect(
  "getChangeRequestHeadSha reads only REST pulls/{number} with the pinned reviewer token and accepts 40/64-hex OIDs",
  () =>
    Effect.gen(function* () {
      let headSha = "34cdf2c3e38d3a9aa4d448693eea289cf1236d40";
      const { requests, providerEffect } = makeProviderWithHttp(() => ({
        body: { head: { sha: headSha } },
      }));
      const provider = yield* providerEffect;
      assert.isDefined(provider.getChangeRequestHeadSha);

      const sha1 = yield* provider.getChangeRequestHeadSha!({
        cwd: "/w",
        repository: "macs-holding/shop",
        host: "github.com",
        number: 406,
      }).pipe(
        Effect.provideService(
          GitHubAppInstallationAuth.PinnedGitHubCredential,
          pinnedReviewerCredential("tok-shop-reviewer"),
        ),
      );

      expect(sha1).toBe(headSha);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        method: "GET",
        url: "https://api.github.com/repos/macs-holding/shop/pulls/406",
        authorization: "Bearer tok-shop-reviewer",
      });

      headSha = "a".repeat(64);
      const sha256 = yield* provider.getChangeRequestHeadSha!({
        cwd: "/w",
        repository: "macs-holding/shop",
        host: "github.com",
        number: 406,
      }).pipe(
        Effect.provideService(
          GitHubAppInstallationAuth.PinnedGitHubCredential,
          pinnedReviewerCredential("tok-shop-reviewer"),
        ),
      );
      expect(sha256).toBe(headSha);
    }),
);

it.effect(
  "getChangeRequestHeadSha returns null on abbreviated or invalid head shas and propagates 403/404 with getChangeRequestHeadSha operation",
  () =>
    Effect.gen(function* () {
      let mode: "invalid" | "forbidden" | "not-found" = "invalid";
      let invalidSha = "not-a-sha";
      const { providerEffect } = makeProviderWithHttp(() => {
        if (mode === "invalid") return { body: { head: { sha: invalidSha } } };
        if (mode === "forbidden") {
          return { status: 403, body: { message: "Resource not accessible by integration" } };
        }
        return { status: 404, body: { message: "Not Found" } };
      });
      const provider = yield* providerEffect;
      const input = {
        cwd: "/w",
        repository: "scrapline-hq/scrapline",
        host: "github.com",
        number: 2669,
      };
      const pin = pinnedReviewerCredential("tok-scrapline-reviewer");

      for (const candidate of [
        "not-a-sha",
        "f442cb11cb5c",
        "a".repeat(39),
        "a".repeat(41),
        "a".repeat(63),
      ]) {
        invalidSha = candidate;
        const invalid = yield* provider.getChangeRequestHeadSha!(input).pipe(
          Effect.provideService(GitHubAppInstallationAuth.PinnedGitHubCredential, pin),
        );
        expect(invalid).toBeNull();
      }

      mode = "forbidden";
      const forbidden = yield* provider.getChangeRequestHeadSha!(input).pipe(
        Effect.provideService(GitHubAppInstallationAuth.PinnedGitHubCredential, pin),
        Effect.flip,
      );
      expect(forbidden).toMatchObject({
        _tag: "PullRequestProviderError",
        operation: "getChangeRequestHeadSha",
        reason: "forbidden",
      });
      expect(forbidden.detail).toContain("Resource not accessible by integration");

      mode = "not-found";
      const notFound = yield* provider.getChangeRequestHeadSha!(input).pipe(
        Effect.provideService(GitHubAppInstallationAuth.PinnedGitHubCredential, pin),
        Effect.flip,
      );
      expect(notFound).toMatchObject({
        _tag: "PullRequestProviderError",
        operation: "getChangeRequestHeadSha",
        reason: "not-found",
      });
    }),
);

it.effect(
  "minimal reviewer App completes getViewerPermissions + getChangeRequestHeadSha + submitReview when PullRequestCore fails with statusCheckRollup FORBIDDEN",
  () =>
    Effect.gen(function* () {
      const headSha = "f442cb11cb5c1dc43b92c5503810aa83be884131";
      const { requests, providerEffect } = makeProviderWithHttp((req) => {
        if (req.url.endsWith("/graphql")) {
          if (req.body.includes("query ViewerPermissions")) {
            return {
              body: {
                data: {
                  repository: {
                    mergeCommitAllowed: false,
                    squashMergeAllowed: true,
                    rebaseMergeAllowed: false,
                    autoMergeAllowed: true,
                    viewerPermission: null,
                    pullRequest: {
                      viewerCanUpdate: true,
                      viewerDidAuthor: false,
                      headRefOid: headSha,
                      headRepository: { viewerPermission: null },
                    },
                  },
                },
              },
            };
          }
          if (req.body.includes("query PullRequestCore")) {
            return {
              body: {
                data: null,
                errors: [
                  {
                    type: "FORBIDDEN",
                    message: "Resource not accessible by integration",
                    path: [
                      "repository",
                      "pullRequest",
                      "commits",
                      "nodes",
                      0,
                      "commit",
                      "statusCheckRollup",
                    ],
                  },
                ],
              },
            };
          }
        }
        if (req.method === "GET" && req.url.endsWith("/pulls/2669")) {
          return { body: { head: { sha: headSha } } };
        }
        if (req.method === "POST" && req.url.endsWith("/pulls/2669/reviews")) {
          return { body: { id: 999 } };
        }
        return { status: 403, body: { message: "Resource not accessible by integration" } };
      });

      const provider = yield* providerEffect;
      const input = {
        cwd: "/w",
        repository: "scrapline-hq/scrapline",
        host: "github.com",
        number: 2669,
      };
      const pin = pinnedReviewerCredential("tok-minimal-reviewer");

      // Reproduce why the old path failed when statusCheckRollup is denied:
      const oldError = yield* provider
        .getChangeRequest(input)
        .pipe(
          Effect.provideService(GitHubAppInstallationAuth.PinnedGitHubCredential, pin),
          Effect.flip,
        );
      expect(oldError.detail).toContain("statusCheckRollup");

      // New lightweight review path never asks for statusCheckRollup or actions/runs:
      yield* Effect.gen(function* () {
        const perms = yield* provider.getViewerPermissions({
          ...input,
          includeUpdateBranch: false,
        });
        expect(perms.verdicts).toContain("approve");
        const resolvedHead = yield* provider.getChangeRequestHeadSha!(input);
        expect(resolvedHead).toBe(headSha);
        yield* provider.submitReview({
          ...input,
          verdict: "approve",
          body: "LGTM",
          comments: [],
          expectedHeadSha: resolvedHead!,
        });
      }).pipe(Effect.provideService(GitHubAppInstallationAuth.PinnedGitHubCredential, pin));

      expect(
        requests.some((r) => r.method === "POST" && r.url.endsWith("/pulls/2669/reviews")),
      ).toBe(true);
      expect(requests.every((r) => r.authorization === "Bearer tok-minimal-reviewer")).toBe(true);
    }),
);
