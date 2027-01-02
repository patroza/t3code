import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ledByTag } from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CloudManagedEndpointRuntime } from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { heardEvent, heardItem } from "../orchestration-v2/LeadHeardFork.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ResourceCleanupService from "../orchestration-v2/ResourceCleanupService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import * as GuestShareService from "./GuestShareService.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for guest shares"),
} satisfies ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerOrchestration = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "guest-share-service" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const layerConnect = Layer.succeed(
  CloudManagedEndpointRuntime,
  CloudManagedEndpointRuntime.of({
    applyConfig: () => Effect.succeed({ status: "disabled" }),
    inspectConnector: Effect.succeed({
      pid: 1,
      readyConnections: 1,
      hostname: "env.t3.test",
      origin: null,
      protocol: "http2",
      connectedOrConfiguredAt: Effect.succeed(0),
      tunnelChanged: Effect.succeed(false),
    }),
    readinessChanged: Stream.empty,
    recoveryRequests: Stream.empty,
    requestRecovery: () => Effect.void,
    restartConnector: () => Effect.succeed(false),
    tunnelConnected: Stream.empty,
    tunnelWanted: Stream.empty,
    withLinkStateLock: (effect) => effect,
  }),
);
const layerProviders = ProviderRegistry.layerEmpty;
const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-guest-share-" });
const layerCleanup = Layer.effect(
  ResourceCleanupService.ResourceCleanupService,
  Effect.gen(function* () {
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    return {
      cleanupScheduledTasks: () => Effect.void,
      cleanupTerminals: () => Effect.void,
      cleanupPreviews: () => Effect.void,
      cleanupDevices: () => Effect.void,
      cleanupAttachments: (attachmentIds) =>
        Effect.forEach(
          attachmentIds,
          (attachmentId) => {
            const path = resolveAttachmentPathById({ attachmentsDir, attachmentId });
            return path === null ? Effect.void : fileSystem.remove(path).pipe(Effect.orDie);
          },
          { discard: true },
        ),
    };
  }),
).pipe(
  Layer.provide(layerConfig),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerAnalytics = Layer.succeed(
  AnalyticsService.AnalyticsService,
  makeTestAnalytics(() => Effect.succeed(true)),
);
const layerTest = GuestShareService.layer.pipe(
  Layer.provideMerge(
    CommandOutputHub.layer.pipe(
      Layer.provideMerge(layerOrchestration.pipe(Layer.provide(layerCleanup))),
    ),
  ),
  Layer.provide(layerProviders),
  Layer.provideMerge(ServerSettings.layerTest({ guestSharingEnabled: true })),
  Layer.provide(layerConnect),
  Layer.provide(layerAnalytics),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(DocumentText.layer),
  Layer.provideMerge(layerConfig),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const threadId = ThreadId.make("thread:lead");

it.effect("a guest of a lead learns nothing of what the user wrote to its threads", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const guestShares = yield* GuestShareService.GuestShareService;
    const sink = yield* EventSink.EventSinkV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make("project"),
      title: "Review me",
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    for (const title of ["Secret lead", "Lead"]) {
      const above = ThreadId.make(`thread:${title}`);
      yield* orchestrator.dispatch({
        type: "thread.tag.set",
        commandId: CommandId.make(`under:${title}`),
        threadId,
        tag: ledByTag(above),
        tagged: true,
        leadParent: { environmentId: EnvironmentId.make("environment"), threadId: above, title },
      });
    }
    const { url } = yield* guestShares.create({ threadId });
    const { token } = yield* guestShares.redeem({
      credential: url.slice(url.indexOf("#") + 1),
      name: "Sam",
    });
    const now = yield* DateTime.now;
    const notice = (id: string) =>
      heardItem(
        threadId,
        {
          environmentId: EnvironmentId.make("environment"),
          threadId: ThreadId.make("thread:other"),
          title: "Secret thread",
          messageId: MessageId.make(id),
          at: "2026-12-25T10:00:00.000Z",
          text: "Secret words",
          isShortened: false,
          files: 0,
        },
        now,
      );
    const note = (id: string) => heardEvent(notice(id), now);
    const old = notice("old");
    yield* sink.write({ events: [note("old")] });
    yield* sink.write({
      events: Array.from({ length: 30 }, (_, index) => ({
        id: EventId.make(`event:ask:${index}`),
        type: "turn-item.updated" as const,
        threadId,
        occurredAt: now,
        payload: {
          ...old,
          id: TurnItemId.make(`ask:${index}`),
          ordinal: index + 1,
          type: "user_message",
          messageId: MessageId.make(`ask:${index}`),
          text: `Ask ${index}`,
          inputIntent: "turn_start",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          leadHeard: undefined,
        } as unknown as OrchestrationV2TurnItem,
      })),
    });
    yield* sink.write({ events: [note("recent")] });

    const [, opening] = Array.from(
      yield* Stream.runCollect(Stream.take(yield* guestShares.stream(token), 2)),
    );
    if (opening?.type !== "thread" || opening.item.kind !== "snapshot")
      return assert.fail("Expected the thread snapshot second.");
    let cursor = opening.item.historyCursor ?? null;
    assert.isNotNull(cursor);
    while (cursor !== null) {
      const page: OrchestrationV2ThreadHistoryPage = yield* guestShares.history(token, cursor);
      assert.notInclude(JSON.stringify(page), "Secret");
      cursor = page.hasMoreHistory ? page.nextCursor : null;
    }
    const refused = yield* Effect.flip(guestShares.item(token, old.id));
    assert.equal(refused.reason, "unavailable");

    const events = yield* guestShares.stream(token);
    yield* sink.write({ events: [note("live")] });
    yield* orchestrator.dispatch({
      type: "thread.tag.set",
      commandId: CommandId.make("tag"),
      threadId,
      tag: "mine",
      tagged: true,
    });
    yield* orchestrator.dispatch({
      type: "thread.guest-share.close",
      commandId: CommandId.make("close"),
      threadId,
    });
    const received = Array.from(yield* Stream.runCollect(events));
    assert.equal(received.at(-1)?.type, "ended");
    assert.isAbove(received.length, 3);
    assert.notInclude(JSON.stringify(received), "Secret");
  }).pipe(Effect.provide(layerTest)),
);
