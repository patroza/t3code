import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_streaming_text_deltas (
      entity_key TEXT NOT NULL,
      chunk_seq INTEGER NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      base_json TEXT,
      delta_text TEXT NOT NULL,
      PRIMARY KEY (entity_key, chunk_seq)
    ) WITHOUT ROWID
  `;
});
