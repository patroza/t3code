import { vi } from "vite-plus/test";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { ConnectionTransientError } from "../connection/model.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { GitHubActionToken, makeGitHubActionToken } from "../platform/githubActionToken.ts";
import {
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  type ConnectionCatalogDocument,
} from "../platform/storageDocument.ts";
import { RpcPermissionGuard } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createPullRequestRouter } from "./pullRequestRouting.ts";
import { withGitHubActionPermissions } from "./githubActionRouting.ts";

it.effect("uses the device token for writes and controls only, and rejects an older server", () =>
  Effect.gen(function* () {
    const ref = {
      projectId: ProjectId.make("p1"),
      host: "github.com",
      repository: "owner/project",
      number: 3,
    };
    let document: ConnectionCatalogDocument = EMPTY_CONNECTION_CATALOG_DOCUMENT;
    const store = makeGitHubActionToken({
      read: Effect.sync(() => document),
      update: (transform) =>
        Effect.sync(() => {
          document = transform(document);
        }),
    });
    let supported = true;
    const calls: Array<[string, string | undefined]> = [];
    const detail = {
      provider: "github",
      url: "https://github.com/owner/project/pull/3",
      state: "open",
      mergeability: "mergeable",
      isDraft: false,
      viewer: "bot",
      viewerPermissions: {},
    } as PullRequestDetail;
    const record = (name: string) => (input: { githubActionToken?: Redacted.Redacted<string> }) =>
      Effect.sync(() => {
        const token = input.githubActionToken && Redacted.value(input.githubActionToken);
        calls.push([name, token]);
        return token
          ? { ...detail, viewer: "personal", viewerPermissions: { adminMerge: true } }
          : detail;
      });
    const session = {
      initialConfig: Effect.sync(() => ({
        environment: { capabilities: { githubActionToken: supported } },
      })),
      client: {
        [WS_METHODS.pullRequestsSubmitReview]: record("review"),
        [WS_METHODS.pullRequestsRunAction]: record("merge"),
        [WS_METHODS.pullRequestsChecks]: record("checks"),
        [WS_METHODS.pullRequestsSummary]: record("summary"),
        [WS_METHODS.pullRequestsDetail]: record("detail"),
      },
    } as unknown as RpcSession;
    const supervisor = {
      target: { environmentId: EnvironmentId.make("selected") },
      session: yield* SubscriptionRef.make(Option.some(session)),
    } as unknown as EnvironmentSupervisor["Service"];
    const registry = {
      entries: yield* SubscriptionRef.make(new Map()),
    } as unknown as EnvironmentRegistry["Service"];
    const route = createPullRequestRouter();
    yield* Effect.gen(function* () {
      yield* store.save("first");
      for (let refresh = 0; refresh < 2; refresh++) {
        const host = yield* route(WS_METHODS.pullRequestsDetail, ref);
        const panel = yield* withGitHubActionPermissions(ref, host);
        expect(panel.viewer).toBe("personal");
        expect(panel.viewerPermissions.adminMerge).toBe(true);
      }
      yield* route(WS_METHODS.pullRequestsSummary, ref);
      yield* route(WS_METHODS.pullRequestsChecks, ref);
      yield* route(WS_METHODS.pullRequestsSubmitReview, {
        ...ref,
        body: "",
        verdict: "approve",
        comments: [],
      });
      yield* store.save("second");
      const merge = route(WS_METHODS.pullRequestsRunAction, {
        ...ref,
        action: "merge",
        adminMerge: true,
        expectedHeadSha: "abc",
      });
      yield* merge;
      supported = false;
      expect((yield* Effect.flip(merge))._tag).toBe("EnvironmentRpcUnavailableError");
      yield* store.save("");
      yield* route(WS_METHODS.pullRequestsRunAction, { ...ref, action: "merge" });
      expect(calls).toEqual([
        ["detail", undefined],
        ["detail", "first"],
        ["detail", undefined],
        ["summary", undefined],
        ["checks", undefined],
        ["review", "first"],
        ["merge", "second"],
        ["merge", undefined],
      ]);
    }).pipe(
      Effect.provideService(EnvironmentSupervisor, supervisor),
      Effect.provideService(EnvironmentRegistry, registry),
      Effect.provideService(GitHubActionToken, store),
      Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
    );
  }),
);

it.effect(
  "rotates the mobile refresh token once for concurrent actions and clears it on replacement",
  () =>
    Effect.gen(function* () {
      let document: ConnectionCatalogDocument = {
        ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
        githubActionToken: "old",
        githubOAuth: { clientId: "id", refreshToken: "refresh", expiresAt: 0 },
      };
      let requests = 0;
      const store = makeGitHubActionToken(
        {
          read: Effect.sync(() => document),
          update: (transform) =>
            Effect.sync(() => {
              document = transform(document);
            }),
        },
        {
          request: async (url, init) => {
            expect(url).toBe("https://github.com/login/oauth/access_token");
            expect(init?.body).toContain("refresh_token=refresh");
            requests++;
            return Response.json({
              access_token: "fresh",
              refresh_token: "rotated",
              expires_in: 28800,
            });
          },
        },
      );
      const tokens = yield* Effect.all([store.read, store.read], { concurrency: "unbounded" });
      expect(requests).toBe(1);
      expect(tokens.map((token) => token && Redacted.value(token))).toEqual(["fresh", "fresh"]);
      expect(document.githubOAuth?.refreshToken).toBe("rotated");
      yield* store.save("manual");
      expect(document.githubOAuth).toBeUndefined();
      expect(document.githubActionToken).toBe("manual");
    }),
);

it.effect("keeps a rotated refresh token when the caller leaves and the first save fails", () =>
  Effect.gen(function* () {
    let document: ConnectionCatalogDocument = {
      ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
      githubActionToken: "old",
      githubOAuth: { clientId: "id", refreshToken: "refresh", expiresAt: 0 },
    };
    const started = yield* Deferred.make<void>();
    const answer = Promise.withResolvers<void>();
    const saveFailed = yield* Deferred.make<void>();
    let requests = 0;
    let saves = 0;
    const store = makeGitHubActionToken(
      {
        read: Effect.sync(() => document),
        update: (transform) =>
          Effect.gen(function* () {
            if (++saves === 1) {
              yield* Deferred.succeed(saveFailed, undefined);
              return yield* new ConnectionTransientError({
                reason: "remote-unavailable",
                detail: "Keychain locked",
              });
            }
            document = transform(document);
          }),
      },
      {
        request: async () => {
          requests++;
          Deferred.doneUnsafe(started, Effect.void);
          await answer.promise;
          return Response.json({
            access_token: "fresh",
            refresh_token: "rotated",
            expires_in: 28800,
          });
        },
      },
    );
    const panel = yield* Effect.forkChild(store.read);
    yield* Deferred.await(started);
    yield* Fiber.interrupt(panel);
    answer.resolve();
    yield* Deferred.await(saveFailed);
    const token = yield* store.read;
    expect(token && Redacted.value(token)).toBe("fresh");
    expect(document.githubOAuth?.refreshToken).toBe("rotated");
    expect(requests).toBe(1);
  }),
);

it.effect("uses the current CLI account on writes and fails closed if it signs out", () =>
  Effect.gen(function* () {
    let document: ConnectionCatalogDocument = {
      ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
      githubCli: true,
    };
    let token: string | null = "first";
    const store = makeGitHubActionToken(
      {
        read: Effect.sync(() => document),
        update: (transform) =>
          Effect.sync(() => {
            document = transform(document);
          }),
      },
      { cli: async () => token },
    );
    const first = yield* store.read;
    token = "second";
    expect(yield* store.cached).toBe(first);
    const next = yield* store.read;
    expect(next && Redacted.value(next)).toBe("second");
    token = null;
    expect(yield* Effect.flip(store.read)).toBe("GitHubCliUnavailable");
    expect(document.githubActionToken).toBeUndefined();
  }),
);

it("handles pending and slow-down device grants without sending refresh credentials to a server", async () => {
  vi.useFakeTimers();
  try {
    const responses = [
      { device_code: "private", user_code: "COPY-ME", interval: 2, expires_in: 900 },
      { error: "authorization_pending" },
      { error: "slow_down" },
      { access_token: "access", refresh_token: "renew", expires_in: 28800 },
    ];
    let document: ConnectionCatalogDocument = EMPTY_CONNECTION_CATALOG_DOCUMENT;
    const store = makeGitHubActionToken(
      {
        read: Effect.sync(() => document),
        update: (transform) =>
          Effect.sync(() => {
            document = transform(document);
          }),
      },
      {
        request: async (url, init) => {
          expect(url).toBe(
            responses.length === 4
              ? "https://github.com/login/device/code"
              : "https://github.com/login/oauth/access_token",
          );
          expect(init?.body).toContain(
            responses.length === 4 ? "workflow%20offline_access" : "device_code=private",
          );
          return Response.json(responses.shift());
        },
      },
    );
    const show = vi.fn();
    const signIn = store.signIn("client", show, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(10999);
    expect(show).toHaveBeenCalledWith("COPY-ME");
    expect(responses).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await signIn;
    expect(document.githubOAuth?.refreshToken).toBe("renew");
    expect(document.githubActionToken).toBe("access");
  } finally {
    vi.useRealTimers();
  }
});
