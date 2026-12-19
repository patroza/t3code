import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, WS_METHODS, type PullRequestDetail } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as SubscriptionRef from "effect/SubscriptionRef";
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
