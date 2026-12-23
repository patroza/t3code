import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import {
  FORK_CHECKPOINT_FRAMES,
  FORK_CHECKPOINT_MAX_AGE_MS,
  FORK_WRITER_BACKSTOP_FRAMES,
} from "./nodeSqliteCheckpointFork.ts";
import * as SqliteClient from "./nodeSqliteClient.ts";

it.effect("configures the writer backstop to the fork 64 MiB checkpoint policy", () =>
  Effect.gen(function* () {
    assert.equal(FORK_CHECKPOINT_FRAMES, 16_000);
    assert.equal(FORK_CHECKPOINT_MAX_AGE_MS, 120_000);
    assert.equal(FORK_WRITER_BACKSTOP_FRAMES, 32_000);

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-checkpoint-" });
    const filename = path.join(dir, "state.sqlite");

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      const [row] = yield* sql<{ readonly wal_autocheckpoint: number }>`PRAGMA wal_autocheckpoint`;
      assert.equal(row?.wal_autocheckpoint, FORK_WRITER_BACKSTOP_FRAMES);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
