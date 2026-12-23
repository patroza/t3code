// oxlint-disable-next-line effecttsgo/node-builtin-import -- spawns a child process to deliver a real SIGKILL crash
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as StreamingTextPersistenceFork from "./StreamingTextPersistenceFork.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import {
  makeMessage,
  makeProviderThread,
  makeRun,
  makeThread,
  makeTurnItem,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";

const makeMemoryStack = (flushIntervalMs = 200) => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerEventStore = EventStore.layer.pipe(Layer.provideMerge(layerDatabase));
  const layerProjectionStore = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(layerDatabase),
  );
  const layerProjectStore = ProjectStore.layer.pipe(Layer.provideMerge(layerDatabase));
  const layerTurnItemPositions = TurnItemPositionStore.layer.pipe(
    Layer.provideMerge(layerDatabase),
  );
  const layerEffectOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
  const layerCommandReceiptStore = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
  const layerStores = Layer.mergeAll(
    layerDatabase,
    layerEventStore,
    layerProjectionStore,
    layerProjectStore,
    layerTurnItemPositions,
    layerEffectOutbox,
    layerCommandReceiptStore,
    ThreadViewers.layer,
    StreamingTextPersistenceFork.layerLive(flushIntervalMs),
  );
  const layerEventSink = EventSink.layer.pipe(Layer.provide(layerStores));
  return Layer.mergeAll(layerStores, layerEventSink);
};

it.effect(
  "publishes streamed chunks live immediately, persists only deltas every 200 ms, and writes full once at end",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = DateTime.makeUnsafe("2026-12-23T12:00:00.000Z");
      const threadId = ThreadId.make("thread-delta-unit");
      const ptId = ProviderThreadId.make("pt-delta-unit");
      const runId = RunId.make("run-delta-unit");
      const msgId = MessageId.make("msg-delta-unit");
      const itemId = TurnItemId.make("item-delta-unit");

      yield* sink.write({
        events: [
          threadCreatedEvent(
            "e-th",
            makeThread(threadId, now, {
              projectId: ProjectId.make("proj-delta"),
              activeProviderThreadId: ptId,
            }),
          ),
          providerThreadUpdatedEvent("e-pt", makeProviderThread(threadId, ptId, now), now),
          runEvent(
            "e-run",
            "run.created",
            makeRun(threadId, runId, now, { providerThreadId: ptId, status: "running" }),
            now,
          ),
        ],
      });
      const baselineSeq = yield* sink.latestSequence({ threadId });

      // Subscribe live before streaming begins.
      const liveFiber = yield* sink
        .stream({ threadId, afterSequence: baselineSeq })
        .pipe(Stream.take(5), Stream.runCollect, Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust(0);

      // Emit 2 chunks within the first 200 ms window.
      const emitStream = (idx: number, text: string, streaming: boolean) => {
        const t = DateTime.add(now, { milliseconds: idx * 50 });
        return sink.write({
          events: [
            messageUpdatedEvent(
              `e-m-${idx}`,
              makeMessage(threadId, msgId, t, { role: "assistant", runId, text, streaming }),
              t,
            ),
            turnItemUpdatedEvent(
              `e-i-${idx}`,
              makeTurnItem(threadId, itemId, t, {
                type: "assistant_message",
                messageId: msgId,
                runId,
                providerThreadId: ptId,
                ordinal: 1,
                status: streaming ? "running" : "completed",
                text,
                streaming,
                completedAt: streaming ? null : t,
              }),
              t,
            ),
          ],
        });
      };

      const s1 = yield* emitStream(1, "Hello ", true);
      const s2 = yield* emitStream(2, "Hello world", true);
      assert.isAbove(s1[0]!.sequence, baselineSeq);
      assert.isAbove(s2[0]!.sequence, s1[1]!.sequence);

      // Before 200 ms: 0 delta rows and 0 new orchestration_events rows.
      const [eventsBeforeFlush] = yield* sql<{ readonly c: number }>`
      SELECT COUNT(*) AS c FROM orchestration_events WHERE stream_id = ${threadId} AND event_type = 'message.updated'
    `;
      const [deltasBeforeFlush] = yield* sql<{ readonly c: number }>`
      SELECT COUNT(*) AS c FROM fork_streaming_text_deltas
    `;
      assert.equal(eventsBeforeFlush?.c, 0);
      assert.equal(deltasBeforeFlush?.c, 0);

      // Advance 200 ms: first delta flush writes chunk_seq 0 with base_json + "Hello world".
      yield* TestClock.adjust("200 millis");
      const deltas1 = yield* sql<{
        readonly entity_key: string;
        readonly chunk_seq: number;
        readonly base_json: string | null;
        readonly delta_text: string;
      }>`
      SELECT entity_key, chunk_seq, base_json, delta_text
      FROM fork_streaming_text_deltas
      ORDER BY entity_key, chunk_seq
    `;
      assert.equal(deltas1.length, 2);
      assert.equal(deltas1[0]?.delta_text, "Hello world");
      assert.isNotNull(deltas1[0]?.base_json);

      // Emit another chunk and flush again: only the appended suffix "!" is stored with base_json NULL.
      yield* emitStream(3, "Hello world!", true);
      yield* TestClock.adjust("200 millis");
      const deltas2 = yield* sql<{
        readonly chunk_seq: number;
        readonly base_json: string | null;
        readonly delta_text: string;
      }>`
      SELECT chunk_seq, base_json, delta_text
      FROM fork_streaming_text_deltas
      WHERE entity_key = ${`message:${msgId}`}
      ORDER BY chunk_seq
    `;
      assert.equal(deltas2.length, 2);
      assert.equal(deltas2[1]?.chunk_seq, 1);
      assert.isNull(deltas2[1]?.base_json);
      assert.equal(deltas2[1]?.delta_text, "!");

      // Complete the answer: written ONCE to orchestration_events + projections, deltas cleared, sequence monotonic.
      const finalStored = yield* emitStream(4, "Hello world! Done.", false);
      assert.isAbove(finalStored[0]!.sequence, s2[1]!.sequence);

      const [eventsAfterFinish] = yield* sql<{ readonly c: number }>`
      SELECT COUNT(*) AS c FROM orchestration_events WHERE stream_id = ${threadId} AND event_type = 'message.updated'
    `;
      const [deltasAfterFinish] = yield* sql<{ readonly c: number }>`
      SELECT COUNT(*) AS c FROM fork_streaming_text_deltas
    `;
      assert.equal(eventsAfterFinish?.c, 1);
      assert.equal(deltasAfterFinish?.c, 0);

      const projection = yield* projections.getThreadProjection(threadId);
      const savedMsg = projection.messages.find((m) => m.id === msgId);
      assert.equal(savedMsg?.text, "Hello world! Done.");
      assert.equal(savedMsg?.streaming, false);

      // Live subscriber saw the early streaming events with strictly increasing sequences.
      const liveItems = Array.from(yield* Fiber.join(liveFiber));
      assert.equal(liveItems.length, 5);
      for (let i = 1; i < liveItems.length; i++) {
        assert.isAbove(liveItems[i]!.sequence, liveItems[i - 1]!.sequence);
      }
    }).pipe(Effect.scoped, Effect.provide(makeMemoryStack(200))),
);

function spawnAndKillOnLine(
  workerScript: string,
  serverCwd: string,
  args: ReadonlyArray<string>,
  shouldKill: (line: string) => boolean,
): Promise<{ readonly lastLine: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(process.execPath, [workerScript, ...args], {
      cwd: serverCwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let buffer = "";
    let lastLine = "";
    let stderr = "";
    let killed = false;

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line.length > 0) {
          lastLine = line;
          if (!killed && shouldKill(line)) {
            killed = true;
            child.kill("SIGKILL");
          }
        }
        newline = buffer.indexOf("\n");
      }
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (killed && signal === "SIGKILL") {
        resolve({ lastLine, stderr });
      } else {
        reject(
          new Error(
            `Streaming crash worker exited unexpectedly (code=${code}, signal=${signal}, lastLine=${lastLine}): ${stderr}`,
          ),
        );
      }
    });
  });
}

it.effect(
  "recovers messages, approvals, tool results, finished answers, and streamed text up to the last 200 ms flush after SIGKILL",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const testDir = path.dirname(NodeURL.fileURLToPath(import.meta.url));
      const workerScript = path.resolve(testDir, "../../scripts/streaming-crash-worker.ts");
      const serverCwd = path.resolve(testDir, "../..");
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stream-crash-" });
      const dbPath = path.join(dir, "statev2.sqlite");

      // Stream 35 chunks at 25 ms (~875 ms total -> at least 3 flushes at 200 ms), then SIGKILL.
      const { lastLine } = yield* Effect.promise(() =>
        spawnAndKillOnLine(workerScript, serverCwd, [dbPath, "200"], (line) => line === "CHUNK:35"),
      );
      const killedAtChunk = Number(lastLine.replace("CHUNK:", ""));
      assert.isAtLeast(killedAtChunk, 35);

      const projection = yield* Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        return yield* store.getThreadProjection(ThreadId.make("thread-stream-crash"));
      }).pipe(
        Effect.provide(
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(SqlitePersistence.layerFromPath(dbPath)),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );

      const userMsg = projection.messages.find((m) => m.id === MessageId.make("msg-user-1"));
      const finishedMsg = projection.messages.find(
        (m) => m.id === MessageId.make("msg-asst-finished"),
      );
      const streamingMsg = projection.messages.find(
        (m) => m.id === MessageId.make("msg-asst-streaming"),
      );
      const approval = projection.runtimeRequests.find(
        (r) => r.id === RuntimeRequestId.make("req-approval-1"),
      );
      const toolItem = projection.turnItems.find((i) => i.id === TurnItemId.make("item-tool-1"));

      // Finished items are never lost.
      assert.equal(userMsg?.text, "Run tool and answer.");
      assert.equal(approval?.status, "resolved");
      assert.equal(toolItem?.type === "dynamic_tool" ? toolItem.output : null, "tool-result-ok");
      assert.equal(finishedMsg?.text, "Finished answer before crash.");
      assert.equal(finishedMsg?.streaming, false);

      // Streamed unfinished text is reconstructed up to at most the last ~250 ms (~10 chunks at 25 ms).
      assert.isDefined(streamingMsg);
      const matches = [...streamingMsg!.text.matchAll(/\[c(\d+)\]/g)];
      const lastRecoveredChunk = Number(matches.at(-1)?.[1] ?? 0);
      assert.isAbove(lastRecoveredChunk, 0);
      assert.isAtMost(killedAtChunk - lastRecoveredChunk, 12);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
