import { MessageId, ProjectId, ThreadId, TurnId } from "@t3tools/contracts/baseSchemas";
import { IdentityUsername, PersonId } from "@t3tools/contracts/identity";
import {
  integrationThreadShellView,
  integrationThreadView,
  type IntegrationThreadShellView,
  type IntegrationThreadView,
} from "@t3tools/shared/integrationThreadView";
import { DISCORD_LINK_REQUEST_MARKER } from "@t3tools/shared/providerModelSelection";
import { it } from "@effect/vitest";
import { DiscordConfig, DiscordREST } from "dfx";
import { DiscordGateway, InteractionsRegistry } from "dfx/gateway";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { describe, expect, it as unitIt, vi } from "vite-plus/test";

import type { DiscordBotConfig } from "../config.ts";
import { IdentityMapStore, makeIdentityMapStore } from "../identityMap.ts";
import { ProjectAliasStore, makeProjectAliasStore } from "../projectAliases.ts";
import {
  ThreadLinkStore,
  type ThreadLink,
  type ThreadLinkStoreService,
} from "../store/ThreadLinkStore.ts";
import { v2Now, v2Project, v2Projection, v2ThreadShell } from "../t3/nativeThreadTestFixtures.ts";
import { T3Session, type T3SessionService } from "../t3/T3Session.ts";
import { BridgeHub, type BridgeEnsureInput, type BridgeHubService } from "./BridgeHub.ts";
import {
  DiscordQueuedPrompts,
  createDiscordQueuedPromptRegistry,
} from "./DiscordQueuedPromptRegistry.ts";
import {
  MAX_LINK_CHECK_RETRIES,
  createGitHubDiscordLinkWatcherState,
  isGitHubDiscordLinkCandidate,
  syncGitHubDiscordLinkRequestsOnce,
} from "./GitHubDiscordLinkWatcher.ts";
import { MentionRouterLive } from "./MentionRouter.ts";

const makeBotConfig = (): DiscordBotConfig => ({
  discordToken: "bot-token",
  t3HttpBaseUrl: "http://127.0.0.1:3773",
  t3BootstrapCredential: undefined,
  t3BearerToken: undefined,
  t3DefaultInstanceId: "codex",
  t3DefaultModel: "gpt-5.4",
  t3DefaultRuntimeMode: "full-access",
  dataDir: "/tmp/t3-discord-bot-test",
  webUiBaseUrl: undefined,
  projectAliasesPath: undefined,
  identityMapPath: undefined,
  honeycombTraceUrlTemplate: undefined,
  alertsChannelId: undefined,
  alertProcessRulesPath: undefined,
  stateSqlitePath: "/tmp/state.sqlite",
  browserEnabled: false,
  browserProfile: "default",
  browserExecutablePath: undefined,
  browserFfmpegPath: "ffmpeg",
  browserAllowedOrigins: [],
  jiraBrowseBaseUrl: undefined,
  jiraSiteHost: undefined,
  teamsEnabled: false,
  teamsTenantId: undefined,
  teamsClientId: undefined,
  teamsClientSecret: undefined,
  teamsChannelsPath: undefined,
  teamsPollIntervalSeconds: 60,
  teamsBotDisplayName: undefined,
  teamsNativeEnabled: false,
  teamsPort: 3978,
  teamsMessagingEndpoint: "/api/messages",
  teamsDefaultProjectShortName: undefined,
});

class TestFetchError extends Schema.TaggedError<TestFetchError>()("TestFetchError", {
  message: Schema.String,
}) {}

const isoNow = DateTime.formatIso(v2Now);
const baseShellView = integrationThreadShellView(v2ThreadShell);
const baseThreadView = integrationThreadView(v2Projection);

function makeTestThread(input: {
  readonly id: string;
  readonly title: string;
  readonly originChannel?: "web" | "discord" | "github";
  readonly withDiscordLinkMarker?: boolean;
}): {
  readonly shellView: IntegrationThreadShellView;
  readonly threadView: IntegrationThreadView;
} {
  const threadId = ThreadId.make(input.id);
  const turnId = TurnId.make(`turn-${input.id}`);
  const originSource =
    input.originChannel === undefined
      ? undefined
      : {
          channel: input.originChannel,
          ...(input.originChannel === "github"
            ? {
                actor: { platformId: "42", displayName: "octocat" },
              }
            : {}),
        };
  const latestTurn = {
    turnId,
    runStatus: "completed",
    state: "completed" as const,
    requestedAt: isoNow,
    startedAt: isoNow,
    completedAt: isoNow,
    assistantMessageId: null,
  };
  const shellView: IntegrationThreadShellView = {
    ...baseShellView,
    id: threadId,
    title: input.title,
    worktreePath: `/worktrees/${input.id}`,
    latestTurn,
    ...(originSource === undefined ? {} : { originSource }),
  };
  const userMessageText = input.withDiscordLinkMarker
    ? `<!--\n${DISCORD_LINK_REQUEST_MARKER}\n-->\n\nPlease inspect`
    : "Ordinary prompt";
  const threadView: IntegrationThreadView = {
    ...baseThreadView,
    id: threadId,
    title: input.title,
    worktreePath: `/worktrees/${input.id}`,
    latestTurn,
    ...(originSource === undefined ? {} : { originSource }),
    messages: [
      {
        id: MessageId.make(`msg-${input.id}`),
        role: "user",
        text: userMessageText,
        turnId,
        streaming: false,
        createdAt: isoNow,
        updatedAt: isoNow,
      },
    ],
  };
  return { shellView, threadView };
}

describe("GitHubDiscordLinkWatcher behavioral regression", () => {
  it.effect(
    "does not call subscribeThread across ordinary threads when linking a GitHub --discord request",
    () =>
      Effect.gen(function* () {
        using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
          if (init?.method === "POST") return Response.json({ id: "pin-msg-1" });
          if (init?.method === "PUT") return new Response(null, { status: 204 });
          return Response.json([]);
        });

        const threads = [
          ...Array.from({ length: 48 }, (_, index) =>
            makeTestThread({
              id: `ordinary-${index}`,
              title: `Ordinary thread ${index}`,
              originChannel: "web",
            }),
          ),
          makeTestThread({
            id: "github-no-marker",
            title: "PR #101 GH: without marker",
            originChannel: "github",
            withDiscordLinkMarker: false,
          }),
          makeTestThread({
            id: "github-with-marker",
            title: "PR #102 GH: with marker",
            originChannel: "github",
            withDiscordLinkMarker: true,
          }),
        ];

        const detailById = new Map(
          threads.map((entry) => [
            String(entry.shellView.id),
            {
              snapshotSequence: 1,
              thread: entry.threadView,
            },
          ]),
        );
        const shellSnapshot = {
          schemaVersion: 1,
          snapshotSequence: 1,
          projects: [v2Project],
          threads: threads.map((entry) => entry.shellView),
          archivedThreads: [],
        };

        const subscribedThreadIds: string[] = [];
        const fetchedThreadIds: string[] = [];
        const ensuredBridges: BridgeEnsureInput[] = [];
        const storedLinks = new Map<string, ThreadLink>();
        const linkedDone = yield* Deferred.make<void>();

        const t3Session = {
          shell: () => Effect.succeed(shellSnapshot),
          getProjectShell: (projectId: ProjectId) =>
            Effect.succeed(projectId === v2Project.id ? v2Project : null),
          subscribeThread: (
            threadId: ThreadId,
            onThread: (thread: IntegrationThreadView) => Effect.Effect<void>,
          ) =>
            Effect.gen(function* () {
              subscribedThreadIds.push(String(threadId));
              const detail = detailById.get(String(threadId));
              if (detail !== undefined) {
                yield* onThread(detail.thread);
              }
              return yield* Effect.never;
            }),
          fetchThreadDetail: (threadId: ThreadId) =>
            Effect.sync(() => {
              fetchedThreadIds.push(String(threadId));
              return detailById.get(String(threadId)) ?? null;
            }),
        } as unknown as T3SessionService;

        const linkStore = {
          list: () => Effect.sync(() => [...storedLinks.values()]),
          getByDiscordThreadId: (discordThreadId: string) =>
            Effect.sync(() => storedLinks.get(discordThreadId) ?? null),
          put: (input: Parameters<ThreadLinkStoreService["put"]>[0]) =>
            Effect.sync(() => {
              const record: ThreadLink = {
                discordThreadId: input.discordThreadId,
                t3ThreadId: input.t3ThreadId,
                projectId: input.projectId,
                channelId: input.channelId,
                guildId: input.guildId,
                createdAt: input.createdAt,
                updatedAt: input.createdAt,
                lastActivityAt: input.createdAt,
                status: "active",
                lastSeenTurnId: null,
                lastFinalizedAssistantId: null,
                lastThreadSnapshotSequence: null,
                lastDeliveredSequence: null,
                sentDiscordUserMessageIds: input.sentDiscordUserMessageIds,
              };
              storedLinks.set(input.discordThreadId, record);
              return record;
            }),
          setJiraIssueKeys: () => Effect.succeed(null),
          appendSentryIssueUrls: () => Effect.succeed(null),
          appendPrUrls: () => Effect.succeed(null),
          setModelHistory: () => Effect.succeed(null),
          setInfoDiscordMessageId: () =>
            Deferred.succeed(linkedDone, undefined).pipe(Effect.asVoid),
        } as unknown as ThreadLinkStoreService;

        const bridgeHub = {
          ensure: (input: BridgeEnsureInput) =>
            Effect.sync(() => {
              ensuredBridges.push(input);
            }),
          drop: () => Effect.void,
          dropAll: () => Effect.void,
          listActive: () => Effect.succeed([]),
          activeCount: () => Effect.succeed(0),
          touch: () => Effect.void,
          getLive: () => Effect.succeed(null),
        } as unknown as BridgeHubService;

        const gateway = {
          shards: Effect.succeed(new Set()),
          handleDispatch: () => Effect.never,
        } as unknown as DiscordGateway;

        const registry = {
          register: () => Effect.void,
        } as unknown as InteractionsRegistry["Service"];

        const rest = {
          getMyUser: () => Effect.succeed({ id: "bot-1", username: "Omegent" }),
          getChannel: (channelId: string) => Effect.succeed({ id: channelId, guild_id: "guild-1" }),
          createMessage: () => Effect.succeed({ id: "starter-msg-1" }),
          createThreadFromMessage: () => Effect.succeed({ id: "discord-thread-1" }),
        } as unknown as DiscordREST["Service"];

        const discordConfig = {
          token: Redacted.make("token"),
          rest: { baseUrl: "https://discord.test/api" },
        } as unknown as DiscordConfig.DiscordConfig["Service"];

        const aliases = makeProjectAliasStore([
          {
            shortName: "project",
            workspaceRoot: v2Project.workspaceRoot,
            discordChannelId: "discord-parent-1",
          },
        ]);

        const envLayer = Layer.mergeAll(
          Layer.succeed(DiscordGateway, gateway),
          Layer.succeed(InteractionsRegistry, registry),
          Layer.succeed(DiscordREST, rest),
          Layer.succeed(DiscordConfig.DiscordConfig, discordConfig),
          Layer.succeed(T3Session, t3Session),
          Layer.succeed(ThreadLinkStore, linkStore),
          Layer.succeed(ProjectAliasStore, aliases),
          Layer.succeed(IdentityMapStore, makeIdentityMapStore([])),
          Layer.succeed(BridgeHub, bridgeHub),
          Layer.succeed(DiscordQueuedPrompts, createDiscordQueuedPromptRegistry()),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Layer.build(MentionRouterLive(makeBotConfig()).pipe(Layer.provide(envLayer)));
            yield* Deferred.await(linkedDone);
          }),
        );

        expect(ensuredBridges.map((entry) => entry.t3ThreadId)).toEqual(["github-with-marker"]);
        expect(subscribedThreadIds).toEqual([]);
        expect(fetchedThreadIds.toSorted()).toEqual(["github-no-marker", "github-with-marker"]);
      }),
  );
});

describe("isGitHubDiscordLinkCandidate", () => {
  unitIt(
    "matches GitHub origin, GitHub participants, and legacy PR # titles while excluding inactive threads",
    () => {
      expect(
        isGitHubDiscordLinkCandidate({
          title: "Custom thread",
          archivedAt: null,
          deletedAt: null,
          originSource: { channel: "github" },
          participantSummaries: undefined,
        }),
      ).toBe(true);

      expect(
        isGitHubDiscordLinkCandidate({
          title: "Main thread",
          archivedAt: null,
          deletedAt: null,
          originSource: { channel: "discord" },
          participantSummaries: [
            {
              personId: PersonId.make("p1"),
              username: IdentityUsername.make("alice"),
              firstChannel: "discord",
              channels: ["discord", "github"],
              firstParticipatedAt: "2026-11-28T00:00:00.000Z",
            },
          ],
        }),
      ).toBe(true);

      expect(
        isGitHubDiscordLinkCandidate({
          title: "PR #42 GH: fix bug",
          archivedAt: null,
          deletedAt: null,
          originSource: null,
          participantSummaries: undefined,
        }),
      ).toBe(true);

      expect(
        isGitHubDiscordLinkCandidate({
          title: "Ordinary web thread",
          archivedAt: null,
          deletedAt: null,
          originSource: { channel: "web" },
          participantSummaries: undefined,
        }),
      ).toBe(false);

      expect(
        isGitHubDiscordLinkCandidate({
          title: "PR #42: archived",
          archivedAt: "2026-11-28T01:00:00.000Z",
          deletedAt: null,
          originSource: { channel: "github" },
          participantSummaries: undefined,
        }),
      ).toBe(false);

      expect(
        isGitHubDiscordLinkCandidate({
          title: "PR #43: deleted",
          archivedAt: null,
          deletedAt: "2026-11-28T01:00:00.000Z",
          originSource: { channel: "github" },
          participantSummaries: undefined,
        }),
      ).toBe(false);
    },
  );
});

describe("syncGitHubDiscordLinkRequestsOnce", () => {
  it.effect(
    "skips unchanged shell references, avoids re-fetching unchanged turn revisions, and re-checks when a new turn or GitHub participant arrives",
    () =>
      Effect.gen(function* () {
        const baseThread = makeTestThread({
          id: "thread-evolve",
          title: "Feature thread",
          originChannel: "web",
          withDiscordLinkMarker: false,
        });
        let currentShellView = baseThread.shellView;
        let currentThreadView = baseThread.threadView;
        let currentShell = {
          projects: [v2Project],
          threads: [currentShellView],
        };
        const fetchedIds: string[] = [];
        const linkedIds: string[] = [];
        const state = createGitHubDiscordLinkWatcherState();

        const deps = {
          getShell: () => Effect.sync(() => currentShell),
          fetchThreadDetail: (threadId: ThreadId) =>
            Effect.sync(() => {
              fetchedIds.push(String(threadId));
              return { thread: currentThreadView };
            }),
          linkThread: ({ target }: { readonly target: typeof currentShellView }) =>
            Effect.sync(() => {
              linkedIds.push(String(target.id));
              return "linked" as const;
            }),
        };

        // Tick 1: web-only thread -> not fetched.
        const tick1 = yield* syncGitHubDiscordLinkRequestsOnce(state, deps);
        expect(tick1).toEqual({ checked: 0, linked: 0, retryableFailures: 0 });
        expect(fetchedIds).toEqual([]);

        // Tick 2: exact same shell object reference -> short-circuits in O(1).
        const tick2 = yield* syncGitHubDiscordLinkRequestsOnce(state, deps);
        expect(tick2).toEqual({ checked: 0, linked: 0, retryableFailures: 0 });

        // Tick 3: GitHub participant joins without marker yet -> fetched once.
        currentShellView = {
          ...currentShellView,
          participantSummaries: [
            {
              personId: PersonId.make("p1"),
              username: IdentityUsername.make("octocat"),
              firstChannel: "github",
              channels: ["github"],
              firstParticipatedAt: "2026-11-28T20:00:00.000Z",
            },
          ],
        };
        currentShell = { projects: [v2Project], threads: [currentShellView] };
        const tick3 = yield* syncGitHubDiscordLinkRequestsOnce(state, deps);
        expect(tick3).toEqual({ checked: 1, linked: 0, retryableFailures: 0 });
        expect(fetchedIds).toEqual(["thread-evolve"]);

        // Tick 4: streaming updatedAt changes within the SAME turn -> NOT re-fetched.
        currentShellView = {
          ...currentShellView,
          updatedAt: "2026-11-28T20:05:00.000Z",
        };
        currentShell = { projects: [v2Project], threads: [currentShellView] };
        const tick4 = yield* syncGitHubDiscordLinkRequestsOnce(state, deps);
        expect(tick4).toEqual({ checked: 0, linked: 0, retryableFailures: 0 });
        expect(fetchedIds).toEqual(["thread-evolve"]);

        // Tick 5: new GitHub turn arrives with --discord marker -> re-fetched and linked!
        const nextTurnId = TurnId.make("turn-next");
        currentShellView = {
          ...currentShellView,
          latestTurn: {
            ...currentShellView.latestTurn!,
            turnId: nextTurnId,
            requestedAt: "2026-11-28T20:06:00.000Z",
          },
        };
        currentThreadView = {
          ...currentThreadView,
          latestTurn: currentShellView.latestTurn,
          messages: [
            ...currentThreadView.messages,
            {
              id: MessageId.make("msg-next"),
              role: "user",
              text: `<!--\n${DISCORD_LINK_REQUEST_MARKER}\n-->\nlink now`,
              turnId: nextTurnId,
              streaming: false,
              createdAt: isoNow,
              updatedAt: isoNow,
            },
          ],
        };
        currentShell = { projects: [v2Project], threads: [currentShellView] };
        const tick5 = yield* syncGitHubDiscordLinkRequestsOnce(state, deps);
        expect(tick5).toEqual({ checked: 1, linked: 1, retryableFailures: 0 });
        expect(fetchedIds).toEqual(["thread-evolve", "thread-evolve"]);
        expect(linkedIds).toEqual(["thread-evolve"]);
      }),
  );

  it.effect(
    "retries transient fetch failures up to MAX_LINK_CHECK_RETRIES and stops spinning on persistent failures",
    () =>
      Effect.gen(function* () {
        const ghThread = makeTestThread({
          id: "gh-flaky",
          title: "PR #55 GH: flaky",
          originChannel: "github",
          withDiscordLinkMarker: true,
        });
        let currentShellView = ghThread.shellView;
        const currentShell = { projects: [v2Project], threads: [currentShellView] };
        let fetchCalls = 0;
        let shouldFail = true;
        const state = createGitHubDiscordLinkWatcherState();

        const deps = {
          getShell: () => Effect.succeed(currentShell),
          fetchThreadDetail: () =>
            Effect.gen(function* () {
              fetchCalls += 1;
              if (shouldFail) {
                return yield* new TestFetchError({ message: "transient HTTP error" });
              }
              return { thread: ghThread.threadView };
            }),
          linkThread: () => Effect.succeed("linked" as const),
        };

        // First MAX_LINK_CHECK_RETRIES attempts try and stop after hitting cap.
        for (let i = 0; i < MAX_LINK_CHECK_RETRIES + 2; i += 1) {
          yield* syncGitHubDiscordLinkRequestsOnce(state, deps);
        }
        expect(fetchCalls).toBe(MAX_LINK_CHECK_RETRIES);

        // Once a new turn advances the revision and HTTP recovers, it links cleanly.
        shouldFail = false;
        currentShellView = {
          ...currentShellView,
          latestTurn: {
            ...currentShellView.latestTurn!,
            turnId: TurnId.make("turn-retry-ok"),
          },
        };
        const recovered = yield* syncGitHubDiscordLinkRequestsOnce(state, {
          ...deps,
          getShell: () => Effect.succeed({ projects: [v2Project], threads: [currentShellView] }),
        });
        expect(recovered).toEqual({ checked: 1, linked: 1, retryableFailures: 0 });
      }),
  );

  it.effect(
    "prunes tracking maps when threads are removed or archived so memory stays bounded across thread churn",
    () =>
      Effect.gen(function* () {
        const state = createGitHubDiscordLinkWatcherState();
        const threads = Array.from({ length: 500 }, (_, index) =>
          makeTestThread({
            id: `churn-${index}`,
            title: `PR #${index} GH: check`,
            originChannel: "github",
            withDiscordLinkMarker: index % 2 === 0,
          }),
        );
        const detailById = new Map(
          threads.map((entry) => [String(entry.shellView.id), { thread: entry.threadView }]),
        );

        let activeThreads = threads.map((entry) => entry.shellView);
        const deps = {
          getShell: () =>
            Effect.sync(() => ({
              projects: [v2Project],
              threads: activeThreads,
            })),
          fetchThreadDetail: (threadId: ThreadId) =>
            Effect.sync(() => detailById.get(String(threadId)) ?? null),
          linkThread: () => Effect.succeed("linked" as const),
        };

        const first = yield* syncGitHubDiscordLinkRequestsOnce(state, deps);
        expect(first).toEqual({ checked: 500, linked: 250, retryableFailures: 0 });
        expect(state.checkedRevisionByThreadId.size).toBe(500);
        expect(state.completedThreadIds.size).toBe(250);

        // All 500 threads archive / disappear from active shell.
        activeThreads = [];
        const second = yield* syncGitHubDiscordLinkRequestsOnce(state, deps);
        expect(second).toEqual({ checked: 0, linked: 0, retryableFailures: 0 });
        expect(state.checkedRevisionByThreadId.size).toBe(0);
        expect(state.completedThreadIds.size).toBe(0);
        expect(state.failedAttemptsByThreadId.size).toBe(0);
      }),
  );
});
