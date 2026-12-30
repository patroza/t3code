import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Links between threads that still have to follow a move (FamilyLinksFork.ts). */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS t3_fork_family_updates (
      id TEXT PRIMARY KEY,
      moved_thread_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      change_json TEXT NOT NULL,
      state TEXT NOT NULL,
      wait_json TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_at TEXT NOT NULL
    )
  `;
});
