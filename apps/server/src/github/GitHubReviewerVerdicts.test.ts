import * as GitHubAppInstallationAuth from "@t3tools/source-control-github/server/appInstallationAuth";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import { describe, expect, it } from "@effect/vitest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import { withReviewerVerdicts } from "./GitHubReviewerVerdicts.ts";

const opener = { appId: "1", privateKeyPath: "/keys/opener.pem" };
const reviewer = { appId: "2", privateKeyPath: "/keys/reviewer.pem" };
const ref = { cwd: "/repo", host: "github.com", repository: "acme/ops", number: 7 };

function authFor(withReviewer: boolean) {
  const entry = {
    ...opener,
    owners: [],
    repos: ["acme/ops"],
    ...(withReviewer ? { reviewer } : {}),
  };
  const resolved: Array<string | undefined> = [];
  const auth = GitHubAppInstallationAuth.GitHubAppInstallationAuth.of({
    config: {
      mode: "apps-file",
      filePath: "/apps.json",
      apps: [entry],
      ownerMap: new Map(),
      repoMap: new Map([["acme/ops", entry]]),
    },
    resolve: (input) => {
      resolved.push(input.role);
      const role = input.role === "reviewer" && withReviewer ? "reviewer" : "opener";
      return Effect.succeed({
        mode: "app",
        host: "github.com",
        token: Redacted.make(`${role}-token`),
        fingerprint: `${role}-fingerprint`,
        appId: role === "reviewer" ? reviewer.appId : opener.appId,
        appSlug: `${role}-app`,
        actor: `${role}-app[bot]`,
        installationId: 1,
      });
    },
    invalidate: () => Effect.void,
  });
  return { auth, resolved };
}

const tokenInUse = Effect.map(GitHubAppInstallationAuth.PinnedGitHubCredential, (pin) =>
  pin === null ? "opener-token" : Redacted.value(pin.token),
);

function provider() {
  const submittedWith: Array<string> = [];
  const api = fakePullRequestProvider("github", {
    // The opener App authored the PR, so GitHub offers it only a comment.
    getViewerPermissions: () =>
      Effect.map(tokenInUse, (token) => ({
        actions: ["merge" as const],
        comment: true,
        resolve: true,
        verdicts:
          token === "reviewer-token"
            ? (["comment", "approve", "request-changes"] as const)
            : (["comment"] as const),
        requestReviewers: true,
      })),
    submitReview: () =>
      Effect.map(tokenInUse, (token) => {
        submittedWith.push(token);
      }),
  });
  return { api, submittedWith };
}

describe("withReviewerVerdicts", () => {
  it.effect(
    "keeps a personal review and its permissions separate from the configured reviewer",
    () =>
      Effect.gen(function* () {
        const { auth, resolved } = authFor(true);
        const { api, submittedWith } = provider();
        const scoped = yield* withReviewerVerdicts(api, auth);
        const submit = scoped.submitReview({ ...ref, verdict: "approve", body: "", comments: [] });
        const personal = Effect.provideService(
          GitHubAppInstallationAuth.PinnedGitHubCredential,
          GitHubAppInstallationAuth.clientPin(Redacted.make("personal")),
        );
        const permissions = yield* scoped.getViewerPermissions(ref).pipe(personal);
        expect(permissions.verdictsAs).toBeUndefined();
        expect(permissions.verdicts).toEqual(["comment"]);
        yield* submit.pipe(personal);
        expect(resolved).toEqual([]);
        yield* submit;
        expect(submittedWith).toEqual(["personal", "reviewer-token"]);
      }),
  );
  it.effect("offers the reviewer App's verdicts on a PR the opener App authored", () =>
    Effect.gen(function* () {
      const { auth } = authFor(true);
      const { api } = provider();
      const permissions = yield* (yield* withReviewerVerdicts(api, auth)).getViewerPermissions(ref);
      expect(permissions.verdicts).toEqual(["comment", "approve", "request-changes"]);
      expect(permissions.verdictsAs).toBe("reviewer-app");
      expect(permissions.actions).toEqual(["merge"]);
    }),
  );

  it.effect("submits the review with the reviewer App's token", () =>
    Effect.gen(function* () {
      const { auth, resolved } = authFor(true);
      const { api, submittedWith } = provider();
      yield* (yield* withReviewerVerdicts(api, auth)).submitReview({
        ...ref,
        verdict: "approve",
        body: "",
        comments: [],
      });
      expect(submittedWith).toEqual(["reviewer-token"]);
      expect(resolved).toEqual(["reviewer"]);
    }),
  );

  it.effect("leaves verdicts and submission unchanged without a reviewer App", () =>
    Effect.gen(function* () {
      const { auth, resolved } = authFor(false);
      const { api, submittedWith } = provider();
      const wrapped = yield* withReviewerVerdicts(api, auth);
      const permissions = yield* wrapped.getViewerPermissions(ref);
      yield* wrapped.submitReview({ ...ref, verdict: "comment", body: "hi", comments: [] });
      expect(permissions.verdicts).toEqual(["comment"]);
      expect(permissions.verdictsAs).toBeUndefined();
      expect(submittedWith).toEqual(["opener-token"]);
      expect(resolved).toEqual([]);
    }),
  );

  it.effect("keeps the opener's permissions when the reviewer read fails", () =>
    Effect.gen(function* () {
      const { auth } = authFor(true);
      const { api } = provider();
      const failing = {
        ...api,
        getViewerPermissions: (input: Parameters<typeof api.getViewerPermissions>[0]) =>
          Effect.flatMap(tokenInUse, (token) =>
            token === "reviewer-token"
              ? Effect.fail(
                  new PullRequestProviderError({
                    provider: SourceControlProviderKind.make("github"),
                    operation: "getViewerPermissions",
                    reason: "rate-limited",
                    detail: "rate limited",
                  }),
                )
              : api.getViewerPermissions(input),
          ),
      };
      const permissions = yield* (yield* withReviewerVerdicts(failing, auth)).getViewerPermissions(
        ref,
      );
      expect(permissions.verdicts).toEqual(["comment"]);
      expect(permissions.actions).toEqual(["merge"]);
    }),
  );
});
