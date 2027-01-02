// oxlint-disable-next-line effecttsgo/node-builtin-import -- spawns a child process to deliver a real SIGKILL crash
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { MessageId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "./Sqlite.ts";

function spawnAndKillOnLine(
  workerScript: string,
  serverCwd: string,
  args: ReadonlyArray<string>,
  shouldKill: (line: string) => boolean,
): Promise<{ readonly lastLine: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const { T3CODE_PROGRESS_WINDOW_MS: _ignored, ...defaultEnv } = process.env;
    const child = NodeChildProcess.spawn(process.execPath, [workerScript, ...args], {
      cwd: serverCwd,
      env: defaultEnv,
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
            `Crash worker exited unexpectedly (code=${code}, signal=${signal}, lastLine=${lastLine}): ${stderr}`,
          ),
        );
      }
    });
  });
}

it.effect(
  "preserves messages, approvals, finished answers, and streamed chunks across SIGKILL",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const testDir = path.dirname(NodeURL.fileURLToPath(import.meta.url));
      const workerScript = path.resolve(testDir, "../../scripts/crash-test-worker.ts");
      const serverCwd = path.resolve(testDir, "../..");
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-crash-stream-" });
      const dbPath = path.join(dir, "statev2.sqlite");

      const { lastLine } = yield* Effect.promise(() =>
        spawnAndKillOnLine(
          workerScript,
          serverCwd,
          ["stream", dbPath],
          (line) => line === "CHUNK:25",
        ),
      );
      const killedAtChunk = Number(lastLine.replace("CHUNK:", ""));
      assert.isAtLeast(killedAtChunk, 25);

      const projection = yield* Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        return yield* store.getThreadProjection(ThreadId.make("thread-crash"));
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

      assert.equal(userMsg?.text, "Please approve and answer.");
      assert.equal(finishedMsg?.text, "Finished answer before crash.");
      assert.equal(finishedMsg?.streaming, false);
      assert.equal(approval?.status, "resolved");
      // Flushed at the real ProgressBuffer.flush boundary (chunk 20) under the default 10s window;
      // chunks 21..25 remained buffered in memory before SIGKILL.
      assert.isDefined(streamingMsg);
      assert.include(streamingMsg!.text, "chunk-20");
      assert.notInclude(streamingMsg!.text, `chunk-${killedAtChunk}`);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("recovers from a ~60 MiB uncheckpointed WAL after SIGKILL without losing rows", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const testDir = path.dirname(NodeURL.fileURLToPath(import.meta.url));
    const workerScript = path.resolve(testDir, "../../scripts/crash-test-worker.ts");
    const serverCwd = path.resolve(testDir, "../..");
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-crash-wal64m-" });
    const dbPath = path.join(dir, "statev2.sqlite");

    yield* Effect.promise(() =>
      spawnAndKillOnLine(workerScript, serverCwd, ["wal64m", dbPath], (line) =>
        line.startsWith("WAL_READY:"),
      ),
    );

    const walBytesBeforeOpen = Number((yield* fs.stat(`${dbPath}-wal`)).size);
    assert.isAbove(walBytesBeforeOpen, 50 * 1024 * 1024);

    const rowCount = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [row] = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM wal_crash_blobs
      `;
      return row?.count ?? 0;
    }).pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
      ),
    );

    assert.equal(rowCount, 900);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
