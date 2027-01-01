import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** A thread on its way here: its history is stored, the thread itself is not (ThreadArrivalFork.ts). */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS t3_fork_thread_arrivals (
      thread_id TEXT PRIMARY KEY,
      digest TEXT NOT NULL,
      total INTEGER NOT NULL,
      bytes INTEGER NOT NULL DEFAULT 0,
      state_json TEXT,
      limits_json TEXT,
      updated_at TEXT NOT NULL
    )
  `;
  // What a lead knew before it moved here (MovedLeadFork.ts). No message, so no client is sent it.
  yield* sql`
    CREATE TABLE IF NOT EXISTS t3_fork_moved_leads (
      thread_id TEXT PRIMARY KEY,
      lead_json TEXT NOT NULL
    )
  `;
});
