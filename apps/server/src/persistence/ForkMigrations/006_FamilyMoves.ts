import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** This machine's part of moving a family of threads, and how far each is (FamilyMoveFork.ts). */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS t3_fork_family_moves (
      id TEXT PRIMARY KEY,
      plan_json TEXT NOT NULL,
      started_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS t3_fork_family_move_threads (
      move_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      place INTEGER NOT NULL,
      state TEXT NOT NULL,
      error TEXT,
      to_environment_id TEXT,
      to_thread_id TEXT,
      changed_at TEXT NOT NULL,
      PRIMARY KEY (move_id, thread_id)
    )
  `;
});
