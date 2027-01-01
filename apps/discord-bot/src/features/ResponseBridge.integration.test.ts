// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/unsafe-effect-type-assertion, effecttsgo/any-unknown-in-error-context -- tests uses Node built-ins at the process boundary; fork integration code written against the earlier Effect diagnostics
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { it } from "@effect/vitest";
import { expect, describe } from "vite-plus/test";
import * as Scope from "effect/Scope";
import { ProjectAliasStore, makeProjectAliasStore } from "../projectAliases.ts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Queue from "effect/Queue";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Stream from "effect/Stream";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as ConfigProvider from "effect/ConfigProvider";
import { IntegrationThreadView } from "@t3tools/shared/integrationThreadView";
import { EventId, TurnId, MessageId } from "@t3tools/contracts/baseSchemas";
import { IdentityUsername } from "@t3tools/contracts/identity";
import { ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE } from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { DiscordBotConfig } from "../config.ts";
import { ThreadLinkStore, makeThreadLinkStore, type ThreadLink } from "../store/ThreadLinkStore.ts";
import { ThreadWarmCacheStore, makeThreadWarmCacheStore } from "../store/ThreadWarmCacheStore.ts";
import { T3Session, type T3SessionService } from "../t3/T3Session.ts";
import {
  BotResponseTransport,
  type BotMessage,
  type BotMessageFields,
  BotTransportError,
  type BotResponseTransportService,
} from "./BotResponseTransport.ts";
import { buildThreadInfoRenderInput } from "./ThreadInfoPin.ts";
import { renderThreadInfoPin } from "../presentation/threadInfoPin.ts";
import {
  bridgeThreadToPlatform,
  isDisallowedTeamsOutputConversation,
  runBridge,
} from "./ResponseBridge.ts";
import { BridgeHub, makeBridgeHub } from "./BridgeHub.ts";
import { buildGroupChatPrompt, type GroupChatRule } from "../teams/groupChats.ts";
import {
  ensureTeamsMirrorLink,
  ingestTeamsGroupChat,
  type TeamsChannelPoster,
  type TeamsMirrorTurn,
} from "./TeamsGroupChatObserver.ts";
import * as Schedule from "effect/Schedule";

const table = "| Item | Status |\n| --- | --- |\n| Build | Ready |";

const time = "2026-10-11T17:50:00.000Z";
const decodeThread = Schema.decodeUnknownSync(IntegrationThreadView);
function fixture(completed: boolean, progress = false, longAnswer = false, withTable = false) {
  return decodeThread({
    id: "thread",
    projectId: "project",
    title: "Time request",
    modelSelection: {
      instanceId: "codex",
      model: "gpt-6.1-sol",
      options: [{ id: "reasoningEffort", value: "medium" }],
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests: [],
    createdAt: time,
    updatedAt: time,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    session: null,
    proposedPlans: [],
    checkpoints: [],
    latestTurn: {
      turnId: "turn",
      state: completed ? "completed" : "running",
      runStatus: completed ? "completed" : progress ? "waiting" : "starting",
      requestedAt: time,
      startedAt: time,
      completedAt: completed ? time : null,
      assistantMessageId: completed ? "answer" : null,
    },
    messages: [
      {
        id: "question",
        role: "user",
        text: "Authorized Teams request: What is the time?",
        turnId: "turn",
        streaming: false,
        createdAt: time,
        updatedAt: time,
      },
      ...(progress
        ? [
            {
              id: "progress-1",
              role: "assistant",
              text: "Reviewing " + "earlier commentary ".repeat(140),
              turnId: "turn",
              streaming: false,
              createdAt: time,
              updatedAt: time,
            },
            {
              id: "progress-2",
              role: "assistant",
              text: "Checking the current result." + (withTable ? "\n\n" + table : ""),
              turnId: "turn",
              streaming: true,
              createdAt: time,
              updatedAt: time,
            },
          ]
        : []),
      ...(completed
        ? [
            {
              id: "answer",
              role: "assistant",
              text:
                (longAnswer ? "A substantial final answer. ".repeat(170) : "") +
                "It’s 19:50 CEST." +
                (withTable ? "\n\n" + table : ""),
              turnId: "turn",
              streaming: true,
              createdAt: time,
              updatedAt: time,
            },
          ]
        : []),
    ],
    activities: completed
      ? [
          {
            id: "usage",
            tone: "info",
            kind: "context-window.updated",
            summary: "usage",
            turnId: "turn",
            createdAt: time,
            payload: { lastInputTokens: 1500, lastOutputTokens: 250, durationMs: 2000 },
          },
        ]
      : [],
  });
}

describe("shared response runner", () => {
  it.live.each([
    { platform: "discord", failure: "provider" },
    { platform: "teams", failure: "provider" },
    { platform: "discord", failure: "none" },
    { platform: "discord", failure: "progress" },
    { platform: "discord", failure: "final" },
    { platform: "discord", failure: "missing" },
    { platform: "discord", failure: "partial-final" },
    { platform: "discord", failure: "accepted-final" },
    { platform: "discord", failure: "late-final" },
    { platform: "discord", failure: "restart" },
    { platform: "discord", failure: "upload" },
    { platform: "discord", failure: "shutdown" },
    { platform: "discord", failure: "same-run-follow-up" },
    { platform: "teams", failure: "none" },
    { platform: "teams", failure: "progress" },
    { platform: "teams", failure: "final" },
    { platform: "teams", failure: "missing" },
    { platform: "teams", failure: "partial-final" },
    { platform: "teams", failure: "accepted-final" },
    { platform: "teams", failure: "late-final" },
    { platform: "teams", failure: "restart" },
    { platform: "teams", failure: "upload" },
    { platform: "teams", failure: "shutdown" },
    { platform: "teams", failure: "same-run-follow-up" },
    { platform: "teams", failure: "workspace" },
    { platform: "teams", failure: "info" },
    { platform: "teams", failure: "setup" },
    { platform: "teams", failure: "echo-order" },
    { platform: "discord", failure: "echo-order" },
    { platform: "teams", failure: "echo-failure" },
    { platform: "discord", failure: "echo-failure" },
    { platform: "teams", failure: "echo-catch-up" },
    { platform: "discord", failure: "echo-catch-up" },
  ] as const)(
    "delivers progress and final replies through $platform (failure=$failure)",
    ({ platform, failure }) =>
      Effect.gen(function* () {
        const directory = yield* Effect.acquireRelease(
          Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "shared-bot-test-"))),
          (directory) =>
            Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
        );
        const persistedLinks = yield* makeThreadLinkStore(directory);
        const linkChanges = yield* SubscriptionRef.make<ThreadLink | null>(null);
        const links = {
          ...persistedLinks,
          updateBridgeHints: (id, hints) =>
            persistedLinks
              .updateBridgeHints(id, hints)
              .pipe(Effect.tap((link) => SubscriptionRef.set(linkChanges, link))),
        } satisfies typeof persistedLinks;
        const awaitLink = (predicate: (link: ThreadLink | null) => boolean) =>
          SubscriptionRef.changes(linkChanges).pipe(Stream.filter(predicate), Stream.runHead);
        const warm = yield* makeThreadWarmCacheStore(directory);
        let running = fixture(false);
        if (failure === "workspace" || failure === "setup")
          running = {
            ...running,
            latestTurn: { ...running.latestTurn!, runStatus: "preparing" },
          };
        let completed = fixture(
          true,
          false,
          ["partial-final", "accepted-final"].includes(failure),
          failure === "none",
        );
        if (failure === "upload") {
          const paths = ["first.txt", "second.txt"].map((name) => NodePath.join(directory, name));
          yield* Effect.sync(() => {
            for (const path of paths) NodeFS.writeFileSync(path, "x".repeat(40));
          });
          completed = {
            ...completed,
            messages: completed.messages.map((message) =>
              message.id === "answer"
                ? {
                    ...message,
                    text:
                      message.text +
                      paths.map((path) => `\n[${NodePath.basename(path)}](${path})`).join(""),
                  }
                : message,
            ),
          };
        }
        yield* links.put({
          sourceKind: platform,
          sourceThreadId: "source",
          discordThreadId: "conversation",
          t3ThreadId: completed.id,
          projectId: completed.projectId,
          channelId: "channel",
          guildId: "team",
          createdAt: time,
          ...(failure === "restart"
            ? {
                lastFinalizedAssistantId: "answer",
                streamDiscordMessageIds: ["1"],
                deliveryReceipt: {
                  assistantId: "answer",
                  turnId: "turn",
                  text: "It’s 19:50 CEST.",
                  messageIds: ["1"],
                  uploads: [],
                  completed: true,
                },
              }
            : {}),
        });
        const config = yield* DiscordBotConfig.pipe(
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
        );
        const orderingCase = ["echo-order", "echo-failure", "echo-catch-up"].includes(failure);
        const echoedAfter = yield* Deferred.make<void>();
        const working = yield* Deferred.make<void>();
        const progress = yield* Deferred.make<void>();
        const followUpProgress = yield* Deferred.make<void>();
        const followUpFinal = yield* Deferred.make<string>();
        const resumed = yield* Deferred.make<void>();
        const grown = yield* Deferred.make<string>();
        const blockedWrite = yield* Deferred.make<void>();
        const releaseWrite = yield* Deferred.make<void>();
        let stopped = false;
        let writesAfterStop = 0;
        const failed = yield* Deferred.make<void>();
        const final = yield* Deferred.make<string>();
        const info = yield* Deferred.make<string>();
        const setupFailed = yield* Deferred.make<void>();
        const providerFailed = yield* Deferred.make<void>();
        const ready = yield* Deferred.make<void>();
        const messages = new Map<string, BotMessage>();
        let counter = 0;
        let didFail = false;
        const fieldsById = new Map<string, BotMessageFields>();
        const deliveryOrder: string[] = [];
        const progressIds = new Set<string>();
        const infoContent: string[] = [];
        let infoSucceeded = false;
        const write = (content: string, id?: string, fields: BotMessageFields = { content }) =>
          Effect.gen(function* () {
            if (platform === "teams") expect(infoSucceeded).toBe(true);
            if (stopped) writesAfterStop += 1;
            deliveryOrder.push(content);
            const message = { id: id ?? String(++counter), content, author: { id: "bot" } };
            messages.set(message.id, message);
            fieldsById.set(message.id, fields);
            if (content.includes("Please try another model"))
              yield* Deferred.succeed(providerFailed, undefined);
            if (content.includes("a later note")) yield* Deferred.succeed(echoedAfter, undefined);
            if (fields.actions?.some((action) => action.command === "stop"))
              progressIds.add(message.id);
            if (content.includes("Following up on the same run."))
              yield* Deferred.succeed(followUpProgress, undefined);
            if (content.includes("The follow-up is complete."))
              yield* Deferred.succeed(followUpFinal, content);
            if (content.includes("Additional final details"))
              yield* Deferred.succeed(grown, content);
            if (content.includes("Checking the current result.") && content.includes("_Working"))
              yield* Deferred.succeed(resumed, undefined);
            if (content.includes("Checking the current result."))
              yield* Deferred.succeed(progress, undefined);
            if (/working|starting/iu.test(content)) yield* Deferred.succeed(working, undefined);
            if (content.includes("It’s 19:50 CEST.") && content.includes("↑1.5k"))
              yield* Deferred.succeed(final, content);
            return message;
          });
        const adapter: BotResponseTransportService = {
          platform,
          config: { ...config, webUiBaseUrl: "https://example.com" },
          contentLimit: 2000,
          fileLimit: 10,
          uploadLimitBytes: failure === "upload" ? 60 : 10_000_000,
          normalizeContent: (text) => text.trim(),
          getMyUser: () => Effect.succeed({ id: "bot" }),
          getChannel: (id) =>
            Effect.succeed({
              id,
              type: 0,
              topic: failure === "same-run-follow-up" ? "" : "omegent-ips",
            }),
          updateChannel: () => Effect.void,
          getMessage: (_, id) => Effect.succeed(messages.get(id)!),
          listMessages: () => Effect.succeed([...messages.values()].reverse()),
          createMessage: (_, fields) =>
            Effect.gen(function* () {
              if (
                failure === "echo-failure" &&
                !didFail &&
                fields.content.includes("should be fixed")
              ) {
                didFail = true;
                expect(
                  [...messages.values()].some((message) =>
                    message.content.includes("It’s 19:50 CEST."),
                  ),
                ).toBe(false);
                return yield* new BotTransportError({ cause: new Error("temporary echo failure") });
              }
              if (failure === "final" && !didFail && fields.content.includes("It’s 19:50 CEST.")) {
                didFail = true;
                expect(
                  [...messages.values()].some((message) =>
                    message.content.includes("Checking the current result."),
                  ),
                ).toBe(true);
                return yield* new BotTransportError({
                  cause: new Error("temporary final failure"),
                });
              }
              if (
                ["partial-final", "accepted-final"].includes(failure) &&
                !didFail &&
                fields.content.includes("substantial final")
              ) {
                didFail = true;
                if (failure === "accepted-final") yield* write(fields.content, undefined, fields);
                return yield* new BotTransportError({
                  cause: new Error("temporary final chunk failure"),
                });
              }
              return yield* write(fields.content, undefined, fields);
            }),
          updateMessage: (_, id, fields) =>
            Effect.gen(function* () {
              if (
                failure === "shutdown" &&
                fields.content.includes("Checking the current result.")
              ) {
                yield* Deferred.succeed(blockedWrite, undefined);
                yield* Deferred.await(releaseWrite);
              }
              if (
                platform === "teams" &&
                failure === "final" &&
                !didFail &&
                fields.content.includes("It’s 19:50 CEST.")
              ) {
                didFail = true;
                return yield* new BotTransportError({
                  cause: new Error("temporary final failure"),
                });
              }
              if (
                platform === "teams" &&
                ["partial-final", "accepted-final"].includes(failure) &&
                !didFail &&
                fields.content.includes("substantial final")
              ) {
                didFail = true;
                if (failure === "accepted-final") yield* write(fields.content, id, fields);
                return yield* new BotTransportError({
                  cause: new Error("temporary final chunk failure"),
                });
              }
              if (
                !didFail &&
                ["progress", "missing"].includes(failure) &&
                fields.content.includes("Checking the current result.")
              ) {
                didFail = true;
                yield* Deferred.succeed(failed, undefined);
                if (failure === "missing") messages.delete(id);
                return yield* new BotTransportError({
                  ...(failure === "missing" ? { reason: "message-not-found" as const } : {}),
                  cause: new Error("temporary rate limit"),
                });
              }
              const message = yield* write(fields.content, id, fields);
              fieldsById.set(message.id, fields);
              if (fields.content.includes("Checking the current result."))
                yield* Deferred.succeed(progress, undefined);
              return message;
            }),
          deleteMessage: (_, id) =>
            Effect.sync(() => {
              messages.delete(id);
            }),
          createMessageWithFiles: (_, content, files) =>
            Effect.gen(function* () {
              if (
                failure === "upload" &&
                files.some((file) => file.name === "second.txt") &&
                !didFail
              ) {
                didFail = true;
                return yield* new BotTransportError({
                  cause: new Error("temporary upload failure"),
                });
              }
              return yield* write(content);
            }),
          upsertThreadInfo: (input) =>
            Effect.gen(function* () {
              if (failure === "info" && !didFail) {
                didFail = true;
                expect(deliveryOrder).toEqual([]);
                return yield* new BotTransportError({ cause: new Error("info unavailable") });
              }
              deliveryOrder.push("thread-info");
              infoContent.push(
                renderThreadInfoPin(
                  buildThreadInfoRenderInput({
                    ...input,
                    webLink: "https://example.com/?thread=thread",
                  }),
                ),
              );
              infoSucceeded = true;
              yield* links.setModelHistory("conversation", {
                initialModelLine: "codex/gpt-6.1-sol",
                currentModelLine: "codex/gpt-6.1-sol",
                modelSinceAt: null,
              });
              yield* links.setInfoDiscordMessageId("conversation", "info");
              yield* Deferred.succeed(info, input.modelSelection?.model ?? "");
              if (input.workspaceStatus === "failed")
                yield* Deferred.succeed(setupFailed, undefined);
            }),
        };
        if (failure === "restart") {
          counter = 1;
          messages.set("1", { id: "1", content: "It’s 19:50 CEST.", author: { id: "bot" } });
        }
        let latest = failure === "restart" ? completed : running;
        const session = {
          fetchThreadDetail: () => Effect.succeed({ thread: latest, snapshotSequence: 1 }),
          getProjectShell: () => Effect.succeed(null),
          refreshVcsStatus: () => Effect.succeed(null),
          subscribeThread: (
            _id: Parameters<T3SessionService["subscribeThread"]>[0],
            onThread: Parameters<T3SessionService["subscribeThread"]>[1],
          ) =>
            Effect.gen(function* () {
              if (failure === "restart") {
                yield* onThread(completed);
                return yield* Effect.never;
              }
              yield* onThread(running);
              yield* Deferred.await(working);
              if (orderingCase) {
                const user = completed.messages[0]!;
                const source = {
                  channel: "desktop" as const,
                  username: IdentityUsername.make("patroza"),
                };
                const priorAnswer = {
                  ...completed.messages.at(-1)!,
                  id: MessageId.make("previous-answer"),
                  turnId: TurnId.make("previous-turn"),
                  text: "Earlier settled answer. ".repeat(5),
                };
                completed = {
                  ...completed,
                  messages: [
                    user,
                    ...(failure === "echo-catch-up" ? [priorAnswer] : []),
                    {
                      ...user,
                      id: MessageId.make("before-answer"),
                      text: "should be fixed",
                      source,
                    },
                    ...completed.messages.slice(1),
                  ],
                };
                latest = completed;
                yield* onThread(latest);
                yield* Deferred.await(final);
                yield* awaitLink((link) => link?.deliveryReceipt?.completed === true);
                latest = {
                  ...completed,
                  messages: [
                    ...completed.messages,
                    { ...user, id: MessageId.make("after-answer"), text: "a later note", source },
                  ],
                };
                yield* onThread(latest);
                return yield* Effect.never;
              }
              if (failure === "provider") {
                latest = {
                  ...running,
                  latestTurn: {
                    ...running.latestTurn!,
                    state: "error",
                    runStatus: "failed",
                    completedAt: time,
                  },
                  activities: [
                    {
                      id: EventId.make("provider-failure"),
                      turnId: running.latestTurn!.turnId,
                      tone: "error",
                      kind: "tool.updated",
                      summary: "Provider error",
                      createdAt: time,
                      payload: {
                        itemType: "error",
                        failure: {
                          class: "usage_limit",
                          message: "Balance exhausted",
                          resetAt: "2030-01-01T00:00:00.000Z",
                        },
                      },
                    },
                  ],
                };
                yield* onThread(latest);
                yield* Deferred.await(providerFailed);
                yield* onThread(latest);
                return yield* Effect.never;
              }
              if (failure === "setup") {
                latest = {
                  ...running,
                  latestTurn: { ...running.latestTurn!, state: "error", runStatus: "failed" },
                  activities: [
                    {
                      id: EventId.make("setup-error"),
                      turnId: running.latestTurn!.turnId,
                      tone: "error",
                      kind: "tool.updated",
                      summary: "Setup failed",
                      payload: {
                        status: "failed",
                        failure: {
                          code: ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
                        },
                      },
                      createdAt: time,
                    },
                  ],
                };
                yield* onThread(latest);
                return yield* Effect.never;
              }
              latest = fixture(false, true, false, failure === "none");
              if (failure === "workspace") {
                latest = { ...latest, worktreePath: "/worktrees/scanner/task", branch: "task" };
                completed = {
                  ...completed,
                  worktreePath: latest.worktreePath,
                  branch: latest.branch,
                };
              }
              yield* onThread(latest);
              if (failure === "progress" || failure === "missing") {
                yield* Deferred.await(failed);
              }
              yield* Deferred.await(progress);
              const progressText = [...messages.values()][0]?.content;
              if (failure === "none" && platform === "teams") expect(progressText).toContain(table);
              else if (failure === "none") {
                expect(progressText).not.toContain("| Item | Status |");
                expect(progressText).toContain("Build");
                expect(progressText).toContain("Ready");
              }
              expect(messages.size).toBe(1);
              expect([...messages.values()][0]?.content).toContain("_Waiting..");
              expect([...messages.values()][0]?.content).not.toContain("earlier commentary");
              expect(fieldsById.get([...messages.keys()][0]!)?.actions?.[0]?.command).toBe("stop");
              latest = { ...latest, latestTurn: { ...latest.latestTurn!, runStatus: "running" } };
              yield* onThread(latest);
              yield* Deferred.await(resumed);
              expect([...messages.values()][0]?.content).toContain("_Working..");
              latest = completed;
              yield* onThread(completed);
              if (failure === "same-run-follow-up") {
                yield* Deferred.await(final);
                yield* awaitLink((link) => link?.deliveryReceipt?.completed === true);
                const firstReply = [...messages.values()].find((message) =>
                  message.content.includes("It’s 19:50 CEST."),
                )!;
                // Teams keeps that bubble and replaces Working.. Discord posts a new one.
                expect(progressIds.has(firstReply.id)).toBe(platform === "teams");
                if (platform !== "teams")
                  expect([...progressIds].some((id) => messages.has(id))).toBe(false);
                const followUp = {
                  ...completed.messages.at(-1)!,
                  id: MessageId.make("answer-2"),
                  text: "Following up on the same run.",
                  streaming: true,
                };
                latest = {
                  ...running,
                  messages: [...completed.messages, followUp],
                };
                yield* onThread(latest);
                yield* Deferred.await(followUpProgress);
                expect(messages.get(firstReply.id)?.content).toBe(firstReply.content);
                expect(messages.size).toBe(2);
                latest = {
                  ...completed,
                  latestTurn: { ...completed.latestTurn!, assistantMessageId: followUp.id },
                  messages: [
                    ...completed.messages,
                    {
                      ...followUp,
                      text: "The follow-up is complete.",
                      streaming: false,
                    },
                  ],
                };
                yield* onThread(latest);
              }
              if (failure === "late-final") {
                yield* Deferred.await(final);
                yield* awaitLink((link) => link?.deliveryReceipt?.completed === true);
                latest = {
                  ...completed,
                  messages: completed.messages.map((message) =>
                    message.id === "answer"
                      ? {
                          ...message,
                          text:
                            message.text +
                            " Additional final details prove that an already finalized message is updated in place.",
                        }
                      : message,
                  ),
                };
                yield* onThread(latest);
              }
              return yield* Effect.never;
            }),
        } as unknown as T3SessionService;
        const hub = yield* makeBridgeHub(runBridge);
        const bridgeEffect =
          platform === "teams" && failure === "none"
            ? bridgeThreadToPlatform({
                conversationId: "conversation",
                threadId: "thread",
                sentUserMessageIds: ["question"],
              }).pipe(Effect.andThen(Effect.never))
            : runBridge(
                {
                  discordChannelId: "conversation",
                  t3ThreadId: "thread",
                  sentDiscordUserMessageIds: ["question"],
                },
                ready,
                {
                  noteSentUserMessageIds: () => Effect.void,
                  adoptWorkingAckMessageId: () => Effect.void,
                  refreshThreadIndicators: () => Effect.succeed({ ok: false, error: "unused" }),
                },
              );
        const fiber = yield* bridgeEffect.pipe(
          Effect.provideService(BridgeHub, hub),
          Effect.provideService(T3Session, session),
          Effect.provideService(BotResponseTransport, adapter),
          Effect.provideService(ThreadLinkStore, links),
          Effect.provideService(ThreadWarmCacheStore, warm),
          Effect.provideService(ProjectAliasStore, makeProjectAliasStore([])),
          // T3Session erases subscriber callback requirements; all bridge services are supplied.
          (effect) => effect as Effect.Effect<void, unknown, Scope.Scope>,
          Effect.forkChild,
        );
        if (failure === "provider") {
          yield* Deferred.await(providerFailed);
          yield* awaitLink((link) => link?.deliveryReceipt?.completed === true);
          expect([...messages.values()].map((message) => message.content)).toEqual([
            expect.stringContaining("Please try another model"),
          ]);
          expect([...messages.values()][0]?.content).toContain("Balance exhausted");
          expect([...messages.values()][0]?.content).toContain(
            "resets at 2030-01-01T00:00:00.000Z",
          );
          expect([...messages.values()][0]?.content).not.toContain("Working");
          yield* Fiber.interrupt(fiber);
          return;
        }
        if (failure === "setup") {
          yield* Deferred.await(setupFailed);
          expect(infoContent[0]).toContain("Preparing workspace…");
          expect(infoContent.at(-1)).toContain("Workspace setup failed.");
          expect(infoContent.at(-1)).not.toContain("local (no worktree)");
          expect(deliveryOrder[0]).toBe("thread-info");
          yield* hub.dropAll();
          yield* Fiber.interrupt(fiber);
          return;
        }
        if (failure === "shutdown") {
          yield* Deferred.await(blockedWrite);
          yield* Fiber.interrupt(fiber).pipe(Effect.timeout("2 seconds"));
          stopped = true;
          yield* Deferred.succeed(releaseWrite, undefined);
          expect(fiber.pollUnsafe()).toBeDefined();
          expect(writesAfterStop).toBe(0);
          return;
        }
        if (failure === "restart") {
          yield* Deferred.await(info);
          yield* Fiber.interrupt(fiber);
          expect(counter).toBe(1);
          expect([...messages.values()].map((message) => message.content)).toEqual([
            "It’s 19:50 CEST.",
          ]);
          return;
        }
        const answer = yield* Deferred.await(
          failure === "late-final"
            ? grown
            : failure === "same-run-follow-up"
              ? followUpFinal
              : final,
        );
        if (orderingCase) yield* Deferred.await(echoedAfter);
        const finalAssistantId = failure === "same-run-follow-up" ? "answer-2" : "answer";
        yield* awaitLink(
          (link) =>
            link?.lastFinalizedAssistantId === finalAssistantId &&
            link.deliveryReceipt?.completed === true &&
            (failure !== "late-final" ||
              link.deliveryReceipt.text.includes("Additional final details")),
        );
        expect(messages.size).toBe(
          ["partial-final", "accepted-final", "upload"].includes(failure)
            ? 3
            : orderingCase
              ? failure === "echo-catch-up"
                ? 4
                : 3
              : failure === "same-run-follow-up"
                ? 2
                : 1,
        );
        if (orderingCase) {
          const contents = [...messages.values()].map((message) => message.content);
          const beforeIndex = contents.findIndex((content) => content.includes("should be fixed"));
          const answerIndex = contents.findIndex((content) => content.includes("It’s 19:50 CEST."));
          const afterIndex = contents.findIndex((content) => content.includes("a later note"));
          // Teams replaces the Working bubble, so the answer keeps that message's place.
          if (platform === "discord") {
            expect(beforeIndex).toBeLessThan(answerIndex);
            expect(answerIndex).toBeLessThan(afterIndex);
          }
          expect(contents.filter((content) => content.includes("It’s 19:50 CEST."))).toHaveLength(
            1,
          );
          expect(contents.filter((content) => content.includes("should be fixed"))).toHaveLength(1);
          if (failure === "echo-catch-up") {
            expect(
              contents.findIndex((content) => content.includes("Earlier settled answer.")),
            ).toBeLessThan(beforeIndex);
          }
        }
        if (!orderingCase)
          expect(counter).toBe(
            messages.size +
              (failure === "missing" ? 1 : 0) +
              (platform === "teams" ? 0 : failure === "same-run-follow-up" ? 2 : 1),
          );
        expect(didFail).toBe(
          ![
            "none",
            "late-final",
            "same-run-follow-up",
            "workspace",
            "echo-order",
            "echo-catch-up",
          ].includes(failure),
        );
        if (failure === "workspace") {
          expect(infoContent[0]).toContain("Preparing workspace…");
          expect(infoContent[0]).not.toContain("local (no worktree)");
          expect(infoContent.at(-1)).toContain("Worktree: `/worktrees/scanner/task`");
          expect(infoContent.at(-1)).not.toContain("Preparing workspace…");
          expect(infoContent).toHaveLength(2);
        }
        if (platform === "teams") {
          expect(
            [...messages.values()].some(
              (message) => progressIds.has(message.id) && !/working/iu.test(message.content),
            ),
          ).toBe(true);
        } else {
          expect([...progressIds].some((id) => messages.has(id))).toBe(false);
          expect([...messages.keys()].every((id) => !progressIds.has(id))).toBe(true);
        }
        expect(
          [...messages.keys()].every(
            (id) => !fieldsById.get(id)?.actions?.some((action) => action.command === "stop"),
          ),
        ).toBe(true);
        const deliveredText = [...messages.values()].map((message) => message.content).join("\n");
        if (failure === "none" && platform === "teams") expect(deliveredText).toContain(table);
        else if (failure === "none") {
          expect(deliveredText).not.toContain("| Item | Status |");
          expect(deliveredText).toContain("Build");
          expect(deliveredText).toContain("Ready");
        }
        if (platform === "teams") expect(deliveryOrder[0]).toBe("thread-info");
        expect(answer).not.toMatch(/working/iu);
        expect(answer).toContain("gpt-6.1-sol");
        expect(answer).toContain("effort medium");
        expect(answer).toContain("↑1.5k ↓250");
        expect(answer).toContain("[Open](https://example.com");
        expect(yield* Deferred.await(info)).toBe("gpt-6.1-sol");
        yield* hub.dropAll();
        yield* Fiber.interrupt(fiber);
        const stored = yield* links.getByDiscordThreadId("conversation");
        expect(stored?.lastFinalizedAssistantId).toBe(finalAssistantId);
      }).pipe(Effect.scoped),
  );
});

describe("Teams echo suppression and passive group-chat guard", () => {
  const passivePrompt = buildGroupChatPrompt({
    chat: {
      projectShortName: "macs-scanner",
      passive: true,
      title: "Empasa Scanning App",
      mirror: null,
      discordChannelId: null,
    },
    wake: "observe",
    author: "Christian Buckel",
    text: "SFTP Export failing on Empasa",
    messageId: "teams-msg-2",
  });

  function makeEchoTestHarness(input: {
    readonly platform: "teams" | "discord";
    readonly conversationId: string;
    readonly sourceThreadId: string;
    readonly followUpMessage: {
      readonly id: string;
      readonly text: string;
      readonly source?: {
        readonly channel: "teams";
        readonly username?: ReturnType<typeof IdentityUsername.make>;
      };
    };
  }) {
    return Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "teams-echo-test-"))),
        (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const persistedLinks = yield* makeThreadLinkStore(directory);
      const linkChanges = yield* SubscriptionRef.make<ThreadLink | null>(null);
      const links = {
        ...persistedLinks,
        updateBridgeHints: (id, hints) =>
          persistedLinks
            .updateBridgeHints(id, hints)
            .pipe(Effect.tap((link) => SubscriptionRef.set(linkChanges, link))),
      } satisfies typeof persistedLinks;
      const warm = yield* makeThreadWarmCacheStore(directory);
      const config = yield* DiscordBotConfig.pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
      );
      const firstTurn = fixture(true);
      const followUpTurnId = TurnId.make("turn-2");
      const followUpAnswerId = MessageId.make("answer-2");
      const secondTurnRunning = {
        ...firstTurn,
        latestTurn: {
          turnId: followUpTurnId,
          state: "running" as const,
          runStatus: "running" as const,
          requestedAt: time,
          startedAt: time,
          completedAt: null,
          assistantMessageId: null,
        },
        messages: [
          ...firstTurn.messages,
          {
            id: MessageId.make(input.followUpMessage.id),
            role: "user" as const,
            text: input.followUpMessage.text,
            turnId: followUpTurnId,
            streaming: false,
            createdAt: time,
            updatedAt: time,
            ...(input.followUpMessage.source === undefined
              ? {}
              : { source: input.followUpMessage.source }),
          },
        ],
      };
      const secondTurnDone = {
        ...secondTurnRunning,
        latestTurn: {
          ...secondTurnRunning.latestTurn,
          state: "completed" as const,
          runStatus: "completed" as const,
          completedAt: time,
          assistantMessageId: followUpAnswerId,
        },
        messages: [
          ...secondTurnRunning.messages,
          {
            id: followUpAnswerId,
            role: "assistant" as const,
            text: "Checked the SFTP failure logs.",
            turnId: followUpTurnId,
            streaming: false,
            createdAt: time,
            updatedAt: time,
          },
        ],
      };

      yield* links.put({
        sourceKind: "teams",
        sourceThreadId: input.sourceThreadId,
        discordThreadId: input.conversationId,
        t3ThreadId: firstTurn.id,
        projectId: firstTurn.projectId,
        channelId: "channel",
        guildId: "team",
        createdAt: time,
        lastSeenTurnId: "turn",
        lastFinalizedAssistantId: "answer",
      });

      let currentThread = firstTurn;
      const posted: string[] = [];
      const messages = new Map<string, BotMessage>();
      let counter = 0;
      const initialAdopted = yield* Deferred.make<void>();
      const secondAnswerDelivered = yield* Deferred.make<void>();
      let infoUpserts = 0;

      const adapter: BotResponseTransportService = {
        platform: input.platform,
        config: { ...config, webUiBaseUrl: "https://example.com" },
        contentLimit: 2000,
        fileLimit: 10,
        uploadLimitBytes: 10_000_000,
        normalizeContent: (text) => text.trim(),
        getMyUser: () => Effect.succeed({ id: "bot" }),
        getChannel: (id) => Effect.succeed({ id, type: 0, topic: null }),
        updateChannel: () => Effect.void,
        getMessage: (_, id) => Effect.succeed(messages.get(id)!),
        listMessages: () => Effect.succeed([...messages.values()].reverse()),
        createMessage: (_, fields) =>
          Effect.gen(function* () {
            posted.push(fields.content);
            const msg = { id: String(++counter), content: fields.content, author: { id: "bot" } };
            messages.set(msg.id, msg);
            if (fields.content.includes("Checked the SFTP failure logs.")) {
              yield* Deferred.succeed(secondAnswerDelivered, undefined);
            }
            return msg;
          }),
        updateMessage: (_, id, fields) =>
          Effect.gen(function* () {
            posted.push(fields.content);
            const msg = { id, content: fields.content, author: { id: "bot" } };
            messages.set(id, msg);
            if (fields.content.includes("Checked the SFTP failure logs.")) {
              yield* Deferred.succeed(secondAnswerDelivered, undefined);
            }
            return msg;
          }),
        deleteMessage: (_, id) =>
          Effect.sync(() => {
            messages.delete(id);
          }),
        createMessageWithFiles: (_, content) =>
          Effect.sync(() => {
            posted.push(content);
            const msg = { id: String(++counter), content, author: { id: "bot" } };
            messages.set(msg.id, msg);
            return msg;
          }),
        upsertThreadInfo: () =>
          Effect.sync(() => {
            infoUpserts += 1;
          }),
      };

      const session = {
        fetchThreadDetail: () => Effect.succeed({ thread: currentThread, snapshotSequence: 1 }),
        getProjectShell: () => Deferred.succeed(initialAdopted, undefined).pipe(Effect.as(null)),
        refreshVcsStatus: () => Effect.succeed(null),
        subscribeThread: (
          _id: Parameters<T3SessionService["subscribeThread"]>[0],
          onThread: Parameters<T3SessionService["subscribeThread"]>[1],
        ) =>
          Effect.gen(function* () {
            yield* onThread(firstTurn);
            yield* Deferred.await(initialAdopted);
            currentThread = secondTurnRunning;
            yield* onThread(secondTurnRunning);
            currentThread = secondTurnDone;
            yield* onThread(secondTurnDone);
            return yield* Effect.never;
          }),
      } as unknown as T3SessionService;

      const hub = yield* makeBridgeHub(runBridge);
      const fiber = yield* bridgeThreadToPlatform({
        conversationId: input.conversationId,
        threadId: firstTurn.id,
        // Intentionally omit followUpMessage.id to reproduce the startTurn-before-noteSent race.
        sentUserMessageIds: ["question"],
      }).pipe(
        Effect.andThen(Effect.never),
        Effect.provideService(BridgeHub, hub),
        Effect.provideService(T3Session, session),
        Effect.provideService(BotResponseTransport, adapter),
        Effect.provideService(ThreadLinkStore, links),
        Effect.provideService(ThreadWarmCacheStore, warm),
        Effect.provideService(ProjectAliasStore, makeProjectAliasStore([])),
        (effect) => effect as Effect.Effect<void, unknown, Scope.Scope>,
        Effect.forkChild,
      );

      return {
        posted,
        messages,
        getInfoUpserts: () => infoUpserts,
        hub,
        fiber,
        secondAnswerDelivered,
        linkChanges,
        followUpAnswerId,
      };
    });
  }

  it.live(
    "never echoes the passive group-chat instruction prompt into the Teams mirror channel thread",
    () =>
      Effect.gen(function* () {
        const mirrorConversationId =
          "19:ff57061cd9894df08d0d0230c76947af@thread.tacv2;messageid=1796019572505";
        const mirrorSourceKey =
          "native/77e3cbed-2705-4d62-8421-efde364a4eeb/group/19:0dc3c6f26d564d54b983df762f2e1d4a@thread.v2/week-2026-11-30#teams-mirror";
        const harness = yield* makeEchoTestHarness({
          platform: "teams",
          conversationId: mirrorConversationId,
          sourceThreadId: mirrorSourceKey,
          followUpMessage: {
            id: "passive-turn-2",
            text: passivePrompt,
            source: { channel: "teams" },
          },
        });
        yield* Deferred.await(harness.secondAnswerDelivered);
        yield* SubscriptionRef.changes(harness.linkChanges).pipe(
          Stream.filter(
            (link) =>
              link?.lastFinalizedAssistantId === harness.followUpAnswerId &&
              link.deliveryReceipt?.completed === true,
          ),
          Stream.runHead,
        );
        const joined = harness.posted.join("\n");
        expect(joined).toContain("Checked the SFTP failure logs.");
        expect(joined).not.toContain("unknown@teams");
        expect(joined).not.toContain("💭");
        expect(joined).not.toContain("This Teams group chat is passive");
        yield* harness.hub.dropAll();
        yield* Fiber.interrupt(harness.fiber);
      }).pipe(Effect.scoped),
  );

  it.live(
    "never echoes Teams-originated channel input back to Teams even before noteSentUserMessageIds lands",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeEchoTestHarness({
          platform: "teams",
          conversationId: "19:ff57061cd9894df08d0d0230c76947af@thread.tacv2;messageid=999",
          sourceThreadId:
            "native/77e3cbed-2705-4d62-8421-efde364a4eeb/1523eb08-b152-4a1d-91e1-8658cf950273/19:ff57061cd9894df08d0d0230c76947af@thread.tacv2/19:ff57061cd9894df08d0d0230c76947af@thread.tacv2;messageid=999",
          followUpMessage: {
            id: "teams-channel-continue",
            text: "Continue",
            source: { channel: "teams", username: IdentityUsername.make("patroza") },
          },
        });
        yield* Deferred.await(harness.secondAnswerDelivered);
        yield* SubscriptionRef.changes(harness.linkChanges).pipe(
          Stream.filter(
            (link) =>
              link?.lastFinalizedAssistantId === harness.followUpAnswerId &&
              link.deliveryReceipt?.completed === true,
          ),
          Stream.runHead,
        );
        const joined = harness.posted.join("\n");
        expect(joined).toContain("Checked the SFTP failure logs.");
        expect(joined).not.toContain("patroza@teams");
        expect(joined).not.toContain("💭");
        yield* harness.hub.dropAll();
        yield* Fiber.interrupt(harness.fiber);
      }).pipe(Effect.scoped),
  );

  it.live("never echoes the passive group-chat instruction preamble into Discord", () =>
    Effect.gen(function* () {
      const harness = yield* makeEchoTestHarness({
        platform: "discord",
        conversationId: "1576845108223942691",
        sourceThreadId: "native/tenant/team/19:c@thread.tacv2/conv",
        followUpMessage: {
          id: "passive-turn-discord",
          text: passivePrompt,
          source: { channel: "teams" },
        },
      });
      yield* Deferred.await(harness.secondAnswerDelivered);
      yield* SubscriptionRef.changes(harness.linkChanges).pipe(
        Stream.filter(
          (link) =>
            link?.lastFinalizedAssistantId === harness.followUpAnswerId &&
            link.deliveryReceipt?.completed === true,
        ),
        Stream.runHead,
      );
      const joined = harness.posted.join("\n");
      expect(joined).toContain("Checked the SFTP failure logs.");
      expect(joined).not.toContain("unknown@teams");
      expect(joined).not.toContain("This Teams group chat is passive");
      yield* harness.hub.dropAll();
      yield* Fiber.interrupt(harness.fiber);
    }).pipe(Effect.scoped),
  );

  it.live.each([
    {
      name: "Teams group chat conversation id (@thread.v2)",
      conversationId: "19:0dc3c6f26d564d54b983df762f2e1d4a@thread.v2",
      linkSourceThreadId: undefined,
    },
    {
      name: "passive weekly group-chat placeholder",
      conversationId:
        "teams-group:native/77e3cbed-2705-4d62-8421-efde364a4eeb/group/19:0dc3c6f26d564d54b983df762f2e1d4a@thread.v2/week-2026-11-30",
      linkSourceThreadId:
        "native/77e3cbed-2705-4d62-8421-efde364a4eeb/group/19:0dc3c6f26d564d54b983df762f2e1d4a@thread.v2/week-2026-11-30",
    },
    {
      name: "weekly passive group-chat link keyed by non-channel id",
      conversationId: "1576845108223942691",
      linkSourceThreadId:
        "native/77e3cbed-2705-4d62-8421-efde364a4eeb/group/19:0dc3c6f26d564d54b983df762f2e1d4a@thread.v2/week-2026-11-30",
    },
  ])("produces zero Teams output for passive $name", ({ conversationId, linkSourceThreadId }) =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "teams-passive-"))),
        (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const links = yield* makeThreadLinkStore(directory);
      const warm = yield* makeThreadWarmCacheStore(directory);
      const config = yield* DiscordBotConfig.pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
      );
      const thread = fixture(true);
      if (linkSourceThreadId !== undefined) {
        yield* links.put({
          sourceKind: "teams",
          sourceThreadId: linkSourceThreadId,
          discordThreadId: conversationId,
          t3ThreadId: thread.id,
          projectId: thread.projectId,
          channelId: "",
          guildId: "",
          createdAt: time,
        });
      }
      let calls = 0;
      const adapter: BotResponseTransportService = {
        platform: "teams",
        config,
        contentLimit: 2000,
        fileLimit: 10,
        uploadLimitBytes: 10_000_000,
        normalizeContent: (text) => text.trim(),
        getMyUser: () => Effect.succeed({ id: "bot" }),
        getChannel: (id) => Effect.succeed({ id, type: 0, topic: null }),
        updateChannel: () =>
          Effect.sync(() => {
            calls += 1;
          }),
        getMessage: () => Effect.fail(new BotTransportError({ cause: new Error("unused") })),
        listMessages: () => Effect.succeed([]),
        createMessage: () =>
          Effect.sync(() => {
            calls += 1;
            return { id: "msg", content: "", author: { id: "bot" } };
          }),
        updateMessage: () =>
          Effect.sync(() => {
            calls += 1;
            return { id: "msg", content: "", author: { id: "bot" } };
          }),
        deleteMessage: () =>
          Effect.sync(() => {
            calls += 1;
          }),
        createMessageWithFiles: () =>
          Effect.sync(() => {
            calls += 1;
            return { id: "msg", content: "", author: { id: "bot" } };
          }),
        upsertThreadInfo: () =>
          Effect.sync(() => {
            calls += 1;
          }),
      };
      const session = {
        fetchThreadDetail: () => Effect.succeed({ thread, snapshotSequence: 1 }),
        getProjectShell: () => Effect.succeed(null),
        refreshVcsStatus: () => Effect.succeed(null),
        subscribeThread: (
          _id: Parameters<T3SessionService["subscribeThread"]>[0],
          onThread: Parameters<T3SessionService["subscribeThread"]>[1],
        ) => onThread(thread).pipe(Effect.andThen(Effect.never)),
      } as unknown as T3SessionService;
      const hub = yield* makeBridgeHub(runBridge);
      yield* bridgeThreadToPlatform({
        conversationId,
        threadId: thread.id,
        sentUserMessageIds: ["question"],
      }).pipe(
        Effect.provideService(BridgeHub, hub),
        Effect.provideService(T3Session, session),
        Effect.provideService(BotResponseTransport, adapter),
        Effect.provideService(ThreadLinkStore, links),
        Effect.provideService(ThreadWarmCacheStore, warm),
        Effect.provideService(ProjectAliasStore, makeProjectAliasStore([])),
      );
      const ready = yield* Deferred.make<void>();
      yield* runBridge({ discordChannelId: conversationId, t3ThreadId: thread.id }, ready, {
        noteSentUserMessageIds: () => Effect.void,
        adoptWorkingAckMessageId: () => Effect.void,
        refreshThreadIndicators: () => Effect.succeed({ ok: false, error: "unused" }),
      }).pipe(
        Effect.provideService(BridgeHub, hub),
        Effect.provideService(T3Session, session),
        Effect.provideService(BotResponseTransport, adapter),
        Effect.provideService(ThreadLinkStore, links),
        Effect.provideService(ThreadWarmCacheStore, warm),
        Effect.provideService(ProjectAliasStore, makeProjectAliasStore([])),
        (effect) => effect as Effect.Effect<void, unknown, Scope.Scope>,
      );
      expect(calls).toBe(0);
      expect(yield* hub.activeCount()).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.live(
    "runs first-turn observer -> ensureTeamsMirrorLink -> bridge without echoing passive prompts on turn 1 or 2",
    () =>
      Effect.gen(function* () {
        const directory = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "teams-first-turn-mirror-")),
          ),
          (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        const persistedLinks = yield* makeThreadLinkStore(directory);
        const linkChanges = yield* SubscriptionRef.make<ThreadLink | null>(null);
        const links = {
          ...persistedLinks,
          updateBridgeHints: (id, hints) =>
            persistedLinks
              .updateBridgeHints(id, hints)
              .pipe(Effect.tap((link) => SubscriptionRef.set(linkChanges, link))),
        } satisfies typeof persistedLinks;
        const warm = yield* makeThreadWarmCacheStore(directory);
        const config = yield* DiscordBotConfig.pipe(
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
        );
        const configWithDataDir: DiscordBotConfig = {
          ...config,
          dataDir: directory,
          webUiBaseUrl: "https://example.com",
        };
        const mirrorChannelId = "19:ff57061cd9894df08d0d0230c76947af@thread.tacv2";
        const mirrorConversationId = `${mirrorChannelId};messageid=1796019572505`;
        const rules: ReadonlyArray<GroupChatRule> = [
          {
            titleIncludes: "Empasa",
            projectShortName: "scanner",
            mirror: {
              tenantId: "77e3cbed-2705-4d62-8421-efde364a4eeb",
              teamId: "1523eb08-b152-4a1d-91e1-8658cf950273",
              channelId: mirrorChannelId,
            },
          },
        ];

        const t3ThreadId = fixture(true).id;
        let currentThread = fixture(false);
        const turn2Id = TurnId.make("turn-2");
        const turn2AnswerId = MessageId.make("answer-2");
        let turn1SnapshotSent = false;
        const snapshotQueue = yield* Queue.unbounded<typeof currentThread>();

        const postedToTeams: string[] = [];
        const mirrorDirectPosts: string[] = [];
        const messages = new Map<string, BotMessage>();
        let counter = 0;
        const turn1Delivered = yield* Deferred.make<void>();
        const turn2Delivered = yield* Deferred.make<void>();

        const adapter: BotResponseTransportService = {
          platform: "teams",
          config: configWithDataDir,
          contentLimit: 2000,
          fileLimit: 10,
          uploadLimitBytes: 10_000_000,
          normalizeContent: (text) => text.trim(),
          getMyUser: () => Effect.succeed({ id: "bot" }),
          getChannel: (id) => Effect.succeed({ id, type: 0, topic: null }),
          updateChannel: () => Effect.void,
          getMessage: (_, id) => Effect.succeed(messages.get(id)!),
          listMessages: () => Effect.succeed([...messages.values()].reverse()),
          createMessage: (_, fields) =>
            Effect.gen(function* () {
              postedToTeams.push(fields.content);
              const msg = { id: String(++counter), content: fields.content, author: { id: "bot" } };
              messages.set(msg.id, msg);
              if (fields.content.includes("Turn 1 mirror answer.")) {
                yield* Deferred.succeed(turn1Delivered, undefined);
              }
              if (fields.content.includes("Turn 2 mirror answer.")) {
                yield* Deferred.succeed(turn2Delivered, undefined);
              }
              return msg;
            }),
          updateMessage: (_, id, fields) =>
            Effect.gen(function* () {
              postedToTeams.push(fields.content);
              const msg = { id, content: fields.content, author: { id: "bot" } };
              messages.set(id, msg);
              if (fields.content.includes("Turn 1 mirror answer.")) {
                yield* Deferred.succeed(turn1Delivered, undefined);
              }
              if (fields.content.includes("Turn 2 mirror answer.")) {
                yield* Deferred.succeed(turn2Delivered, undefined);
              }
              return msg;
            }),
          deleteMessage: () => Effect.void,
          createMessageWithFiles: (_, content) =>
            Effect.sync(() => {
              postedToTeams.push(content);
              const msg = { id: String(++counter), content, author: { id: "bot" } };
              messages.set(msg.id, msg);
              return msg;
            }),
          upsertThreadInfo: () => Effect.void,
        };

        const session = {
          findProjectByWorkspaceRoot: () =>
            Effect.succeed({
              id: fixture(true).projectId,
              workspaceRoot: "/workspace/scanner",
            }),
          resolveModelSelection: () =>
            Effect.succeed({
              instanceId: fixture(true).modelSelection.instanceId,
              model: fixture(true).modelSelection.model,
            }),
          fetchThreadDetail: () => Effect.succeed({ thread: currentThread, snapshotSequence: 1 }),
          getProjectShell: () => Effect.succeed(null),
          refreshVcsStatus: () => Effect.succeed(null),
          shell: () => Effect.succeed({ threads: [] }),
          serverConfig: () =>
            Effect.succeed({ settings: DEFAULT_SERVER_SETTINGS, newProjectsRoot: "/projects" }),
          listRefs: () => Effect.succeed({ isRepo: false, refs: [] }),
          startTurnWithWorktree: (input: { readonly prompt: string }) =>
            Effect.sync(() => {
              currentThread = {
                ...fixture(false),
                messages: [
                  {
                    id: MessageId.make("m-turn-1"),
                    role: "user",
                    text: input.prompt,
                    turnId: TurnId.make("turn"),
                    streaming: false,
                    createdAt: time,
                    updatedAt: time,
                    source: { channel: "teams" },
                  },
                ],
              };
              return { threadId: t3ThreadId, messageId: "m-turn-1" };
            }),
          startTurn: (input: { readonly prompt: string }) =>
            Effect.sync(() => {
              currentThread = {
                ...currentThread,
                latestTurn: {
                  turnId: turn2Id,
                  state: "running",
                  runStatus: "running",
                  requestedAt: time,
                  startedAt: time,
                  completedAt: null,
                  assistantMessageId: null,
                },
                messages: [
                  ...currentThread.messages,
                  {
                    id: MessageId.make("m-turn-2"),
                    role: "user",
                    text: input.prompt,
                    turnId: turn2Id,
                    streaming: false,
                    createdAt: time,
                    updatedAt: time,
                    source: { channel: "teams" },
                  },
                ],
              };
              return { messageId: "m-turn-2" };
            }),
          subscribeThread: (
            _id: Parameters<T3SessionService["subscribeThread"]>[0],
            onThread: Parameters<T3SessionService["subscribeThread"]>[1],
          ) =>
            Effect.gen(function* () {
              if (!turn1SnapshotSent) {
                turn1SnapshotSent = true;
                currentThread = {
                  ...currentThread,
                  latestTurn: {
                    ...currentThread.latestTurn!,
                    state: "completed",
                    runStatus: "completed",
                    completedAt: time,
                    assistantMessageId: MessageId.make("answer-1"),
                  },
                  messages: [
                    ...currentThread.messages,
                    {
                      id: MessageId.make("answer-1"),
                      role: "assistant",
                      text: "Turn 1 mirror answer.",
                      turnId: TurnId.make("turn"),
                      streaming: false,
                      createdAt: time,
                      updatedAt: time,
                    },
                  ],
                };
              }
              yield* onThread(currentThread);
              return yield* Effect.forever(
                Queue.take(snapshotQueue).pipe(Effect.flatMap((next) => onThread(next))),
              );
            }),
        } as unknown as T3SessionService;

        const poster: TeamsChannelPoster = {
          openThread: async () => ({ id: mirrorChannelId, activityId: "1796019572505" }),
          reply: async (_convId, text) => {
            mirrorDirectPosts.push(text);
          },
        };

        const aliases = makeProjectAliasStore([
          { shortName: "scanner", workspaceRoot: "/workspace/scanner" },
        ]);
        const hub = yield* makeBridgeHub(runBridge);
        const bridgeMirror = (turn: TeamsMirrorTurn) =>
          Effect.gen(function* () {
            yield* ensureTeamsMirrorLink(turn);
            yield* bridgeThreadToPlatform({
              conversationId: turn.conversationId,
              threadId: turn.t3ThreadId,
              sentUserMessageIds: [turn.messageId],
            });
          }).pipe(
            Effect.provideService(BridgeHub, hub),
            Effect.provideService(T3Session, session),
            Effect.provideService(BotResponseTransport, adapter),
            Effect.provideService(ThreadLinkStore, links),
            Effect.provideService(ThreadWarmCacheStore, warm),
            Effect.provideService(ProjectAliasStore, aliases),
          );

        const ingest = (id: string, text: string) =>
          Effect.gen(function* () {
            const runtime = yield* Effect.context<never>();
            return yield* ingestTeamsGroupChat(
              configWithDataDir,
              rules,
              [],
              runtime,
              {
                event: "message",
                tenantId: "77e3cbed-2705-4d62-8421-efde364a4eeb",
                conversationId: "19:0dc3c6f26d564d54b983df762f2e1d4a@thread.v2",
                conversationType: "groupChat",
                title: "Empasa Scanning App",
                text,
                messageId: id,
                author: "Christian Buckel",
                fromBot: false,
                mentionedBot: false,
              },
              poster,
              {
                t3RetrySchedule: Schedule.recurs(0),
                bridgeMirror,
              },
            );
          }).pipe(
            Effect.provideService(BridgeHub, hub),
            Effect.provideService(T3Session, session),
            Effect.provideService(BotResponseTransport, adapter),
            Effect.provideService(ThreadLinkStore, links),
            Effect.provideService(ThreadWarmCacheStore, warm),
            Effect.provideService(ProjectAliasStore, aliases),
          );

        yield* ingest("teams-1", "First customer error");
        yield* Deferred.await(turn1Delivered);

        yield* ingest("teams-2", "Second customer error");
        // Complete turn 2 via the live subscription callback (turn 2 also starts running first).
        yield* Queue.offer(snapshotQueue, currentThread);
        currentThread = {
          ...currentThread,
          latestTurn: {
            ...currentThread.latestTurn!,
            state: "completed",
            runStatus: "completed",
            completedAt: time,
            assistantMessageId: turn2AnswerId,
          },
          messages: [
            ...currentThread.messages,
            {
              id: turn2AnswerId,
              role: "assistant",
              text: "Turn 2 mirror answer.",
              turnId: turn2Id,
              streaming: false,
              createdAt: time,
              updatedAt: time,
            },
          ],
        };
        yield* Queue.offer(snapshotQueue, currentThread);
        yield* Deferred.await(turn2Delivered);
        yield* SubscriptionRef.changes(linkChanges).pipe(
          Stream.filter(
            (link) =>
              link?.discordThreadId === mirrorConversationId &&
              link.lastFinalizedAssistantId === turn2AnswerId,
          ),
          Stream.runHead,
        );

        expect(mirrorDirectPosts.some((text) => text.includes("First customer error"))).toBe(true);
        expect(mirrorDirectPosts.some((text) => text.includes("Second customer error"))).toBe(true);
        const teamsOutput = [...mirrorDirectPosts, ...postedToTeams].join("\n");
        expect(teamsOutput).toContain("Turn 1 mirror answer.");
        expect(teamsOutput).toContain("Turn 2 mirror answer.");
        expect(teamsOutput).not.toContain("unknown@teams");
        expect(teamsOutput).not.toContain("This Teams group chat is passive");

        yield* hub.dropAll();
      }).pipe(Effect.scoped),
  );

  it.live("allows ordinary 1:1 Teams chat delivery while relaying non-Teams inputs cleanly", () =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "teams-personal-"))),
        (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const persistedLinks = yield* makeThreadLinkStore(directory);
      const linkChanges = yield* SubscriptionRef.make<ThreadLink | null>(null);
      const links = {
        ...persistedLinks,
        updateBridgeHints: (id, hints) =>
          persistedLinks
            .updateBridgeHints(id, hints)
            .pipe(Effect.tap((link) => SubscriptionRef.set(linkChanges, link))),
      } satisfies typeof persistedLinks;
      const warm = yield* makeThreadWarmCacheStore(directory);
      const config = yield* DiscordBotConfig.pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
      );
      const conversationId = "19:user_bot@unq.gbl.spaces";
      const sourceThreadId = `native/tenant/personal/${conversationId}`;
      expect(
        isDisallowedTeamsOutputConversation(conversationId, {
          sourceKind: "teams",
          sourceThreadId,
        }),
      ).toBe(false);

      const firstTurn = fixture(true);
      const turn2Id = TurnId.make("turn-2");
      const answer2Id = MessageId.make("answer-2");
      const secondRunning = {
        ...firstTurn,
        latestTurn: {
          turnId: turn2Id,
          state: "running" as const,
          runStatus: "running" as const,
          requestedAt: time,
          startedAt: time,
          completedAt: null,
          assistantMessageId: null,
        },
        messages: [
          ...firstTurn.messages,
          {
            id: MessageId.make("teams-1on1-continue"),
            role: "user" as const,
            text: "Continue",
            turnId: turn2Id,
            streaming: false,
            createdAt: time,
            updatedAt: time,
            source: {
              channel: "teams" as const,
              username: IdentityUsername.make("patroza"),
              location: { threadId: conversationId },
            },
          },
          {
            id: MessageId.make("web-followup"),
            role: "user" as const,
            text: "Also verify staging health",
            turnId: turn2Id,
            streaming: false,
            createdAt: time,
            updatedAt: time,
            source: { channel: "web" as const, username: IdentityUsername.make("patroza") },
          },
        ],
      };
      const secondDone = {
        ...secondRunning,
        latestTurn: {
          ...secondRunning.latestTurn,
          state: "completed" as const,
          runStatus: "completed" as const,
          completedAt: time,
          assistantMessageId: answer2Id,
        },
        messages: [
          ...secondRunning.messages,
          {
            id: answer2Id,
            role: "assistant" as const,
            text: "1:1 reply: staging is healthy.",
            turnId: turn2Id,
            streaming: false,
            createdAt: time,
            updatedAt: time,
          },
        ],
      };

      yield* links.put({
        sourceKind: "teams",
        sourceThreadId,
        discordThreadId: conversationId,
        t3ThreadId: firstTurn.id,
        projectId: firstTurn.projectId,
        channelId: "",
        guildId: "tenant",
        createdAt: time,
        lastSeenTurnId: "turn",
        lastFinalizedAssistantId: "answer",
      });

      const posted: string[] = [];
      const messages = new Map<string, BotMessage>();
      let counter = 0;
      const initialAdopted = yield* Deferred.make<void>();
      const delivered = yield* Deferred.make<void>();
      let currentThread = firstTurn;

      const adapter: BotResponseTransportService = {
        platform: "teams",
        config: { ...config, webUiBaseUrl: "https://example.com" },
        contentLimit: 2000,
        fileLimit: 10,
        uploadLimitBytes: 10_000_000,
        normalizeContent: (text) => text.trim(),
        getMyUser: () => Effect.succeed({ id: "bot" }),
        getChannel: (id) => Effect.succeed({ id, type: 0, topic: null }),
        updateChannel: () => Effect.void,
        getMessage: (_, id) => Effect.succeed(messages.get(id)!),
        listMessages: () => Effect.succeed([...messages.values()].reverse()),
        createMessage: (_, fields) =>
          Effect.gen(function* () {
            posted.push(fields.content);
            const msg = { id: String(++counter), content: fields.content, author: { id: "bot" } };
            messages.set(msg.id, msg);
            if (fields.content.includes("1:1 reply: staging is healthy.")) {
              yield* Deferred.succeed(delivered, undefined);
            }
            return msg;
          }),
        updateMessage: (_, id, fields) =>
          Effect.gen(function* () {
            posted.push(fields.content);
            const msg = { id, content: fields.content, author: { id: "bot" } };
            messages.set(id, msg);
            if (fields.content.includes("1:1 reply: staging is healthy.")) {
              yield* Deferred.succeed(delivered, undefined);
            }
            return msg;
          }),
        deleteMessage: () => Effect.void,
        createMessageWithFiles: (_, content) => Effect.succeed({ id: String(++counter), content }),
        upsertThreadInfo: () => Effect.void,
      };
      const session = {
        fetchThreadDetail: () => Effect.succeed({ thread: currentThread, snapshotSequence: 1 }),
        getProjectShell: () => Deferred.succeed(initialAdopted, undefined).pipe(Effect.as(null)),
        refreshVcsStatus: () => Effect.succeed(null),
        subscribeThread: (
          _id: Parameters<T3SessionService["subscribeThread"]>[0],
          onThread: Parameters<T3SessionService["subscribeThread"]>[1],
        ) =>
          Effect.gen(function* () {
            yield* onThread(firstTurn);
            yield* Deferred.await(initialAdopted);
            currentThread = secondRunning;
            yield* onThread(secondRunning);
            currentThread = secondDone;
            yield* onThread(secondDone);
            return yield* Effect.never;
          }),
      } as unknown as T3SessionService;

      const hub = yield* makeBridgeHub(runBridge);
      const fiber = yield* bridgeThreadToPlatform({
        conversationId,
        threadId: firstTurn.id,
        sentUserMessageIds: ["question"],
      }).pipe(
        Effect.andThen(Effect.never),
        Effect.provideService(BridgeHub, hub),
        Effect.provideService(T3Session, session),
        Effect.provideService(BotResponseTransport, adapter),
        Effect.provideService(ThreadLinkStore, links),
        Effect.provideService(ThreadWarmCacheStore, warm),
        Effect.provideService(ProjectAliasStore, makeProjectAliasStore([])),
        (effect) => effect as Effect.Effect<void, unknown, Scope.Scope>,
        Effect.forkChild,
      );

      yield* Deferred.await(delivered);
      yield* SubscriptionRef.changes(linkChanges).pipe(
        Stream.filter((link) => link?.lastFinalizedAssistantId === answer2Id),
        Stream.runHead,
      );

      const joined = posted.join("\n");
      expect(joined).toContain("1:1 reply: staging is healthy.");
      expect(joined).toContain("Also verify staging health");
      expect(joined).not.toContain("Continue");

      yield* hub.dropAll();
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.scoped),
  );
});
