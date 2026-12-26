import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  makeNode,
  makeProviderThread,
  makeRun,
  makeThread,
  makeTurnItem,
  nodeUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const baseNow = DateTime.makeUnsafe("2026-12-24T06:00:00.000Z");
const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex-paired");

const makeLayer = () => {
  const database = SqlitePersistence.layerMemory;
  const stores = Layer.mergeAll(
    database,
    EventStore.layer.pipe(Layer.provideMerge(database)),
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provideMerge(database)),
    ProjectStore.layer.pipe(Layer.provideMerge(database)),
    TurnItemPositionStore.layer.pipe(Layer.provideMerge(database)),
    EffectOutbox.layer.pipe(Layer.provideMerge(database)),
    CommandReceiptStore.layer.pipe(Layer.provideMerge(database)),
    ThreadViewers.layer,
  );
  const eventSink = EventSink.layer.pipe(Layer.provideMerge(stores));
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "paired-tool-fork-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const threadCommands = ThreadCommandExecutor.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(stores, eventSink)),
  );
  return ProviderEventIngestor.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        stores,
        eventSink,
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
        threadCommands,
        ProviderInstanceRegistry.layerEmpty,
        git,
        NodeCrypto.layer,
      ),
    ),
  );
};

describe("PairedToolTransactionFork (#63048)", () => {
  it.effect(
    "commits paired tool node and turn-item in one transaction in exact order and rolls back both on mid-pair failure",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;

        const threadId = ThreadId.make("paired-tool-thread");
        const ptId = ProviderThreadId.make("paired-tool-pt");
        const runId = RunId.make("paired-tool-run");
        const rootNodeId = NodeId.make("paired-tool-root");
        const sessionId = ProviderSessionId.make("paired-tool-session");

        yield* sink.write({
          events: [
            threadCreatedEvent(
              "pt-th",
              makeThread(threadId, baseNow, {
                projectId: ProjectId.make("proj-paired"),
                activeProviderThreadId: ptId,
              }),
            ),
            providerThreadUpdatedEvent(
              "pt-pt",
              makeProviderThread(threadId, ptId, baseNow),
              baseNow,
            ),
            runEvent(
              "pt-run",
              "run.created",
              makeRun(threadId, runId, baseNow, {
                providerThreadId: ptId,
                rootNodeId,
                status: "running",
              }),
              baseNow,
            ),
            nodeUpdatedEvent(
              "pt-root",
              makeNode(threadId, rootNodeId, baseNow, {
                runId,
                providerThreadId: ptId,
                status: "running",
              }),
              baseNow,
            ),
          ],
        });

        const seqBeforeSuccess = yield* eventStore.latestSequence({ threadId });

        // 1. Happy path: node.updated and turn-item.updated commit together in exact order (node first, then item).
        const okNodeId = NodeId.make("paired-tool-ok-node");
        const okItemId = TurnItemId.make("paired-tool-ok-item");
        const okToolNode = makeNode(threadId, okNodeId, baseNow, {
          runId,
          parentNodeId: rootNodeId,
          rootNodeId,
          kind: "tool_call",
          providerThreadId: ptId,
          status: "running",
        });
        const okToolItem = makeTurnItem(threadId, okItemId, baseNow, {
          type: "command_execution",
          runId,
          nodeId: okNodeId,
          providerThreadId: ptId,
          ordinal: 1,
          status: "running",
          input: "echo ok",
          output: "",
        });

        const storedOk = yield* ingestor.ingestNormalized({
          providerSessionId: sessionId,
          providerInstanceId: instanceId,
          threadId,
          runId,
          event: {
            type: "turn_item.updated",
            driver,
            turnItem: okToolItem,
            toolNode: okToolNode,
          },
        });
        assert.deepEqual(
          storedOk.map((s) => s.event.type),
          ["node.updated", "turn-item.updated"],
        );
        assert.equal(storedOk[0]!.sequence, seqBeforeSuccess + 1);
        assert.equal(storedOk[1]!.sequence, seqBeforeSuccess + 2);

        // 2. Mid-pair failure: abort on the second event (turn-item.updated) after node.updated is inserted.
        // Because both share one SQLite transaction, NEITHER the node nor the item may survive (no half tool call).
        const failNodeId = NodeId.make("paired-tool-fail-node");
        const failItemId = TurnItemId.make("paired-tool-fail-item");
        yield* sql.unsafe(`
          CREATE TEMP TRIGGER fail_second_paired_event
          BEFORE INSERT ON orchestration_events
          WHEN NEW.event_type = 'turn-item.updated' AND NEW.payload_json LIKE '%paired-tool-fail-item%'
          BEGIN
            SELECT RAISE(ABORT, 'simulated mid-pair failure');
          END;
        `);

        const seqBeforeFail = yield* eventStore.latestSequence({ threadId });
        const failToolNode = makeNode(threadId, failNodeId, baseNow, {
          runId,
          parentNodeId: rootNodeId,
          rootNodeId,
          kind: "tool_call",
          providerThreadId: ptId,
          status: "running",
        });
        const failToolItem = makeTurnItem(threadId, failItemId, baseNow, {
          type: "command_execution",
          runId,
          nodeId: failNodeId,
          providerThreadId: ptId,
          ordinal: 2,
          status: "running",
          input: "echo fail",
          output: "",
        });

        const exit = yield* ingestor
          .ingestNormalized({
            providerSessionId: sessionId,
            providerInstanceId: instanceId,
            threadId,
            runId,
            event: {
              type: "turn_item.updated",
              driver,
              turnItem: failToolItem,
              toolNode: failToolNode,
            },
          })
          .pipe(Effect.exit);

        assert.isTrue(Exit.isFailure(exit));
        assert.equal(yield* eventStore.latestSequence({ threadId }), seqBeforeFail);

        const eventsAfterFail = yield* eventStore
          .read({ threadId, afterSequence: seqBeforeFail })
          .pipe(Stream.runCollect);
        assert.equal(eventsAfterFail.length, 0);
        assert.isFalse(yield* projections.isNodeStored(failToolNode));
        assert.isNull(yield* projections.getTurnItem({ threadId, itemId: failItemId }));
      }).pipe(Effect.provide(makeLayer())),
  );
});
