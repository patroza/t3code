import { assert, it } from "@effect/vitest";
import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { openRequestRows, withOpenRequests } from "./OpenRequestsFork.ts";

const at = "2026-12-26T07:00:00.000Z";
const summary = (id: string) => ({
  id: RuntimeRequestId.make(id),
  kind: "user_input" as const,
  createdAt: DateTime.makeUnsafe(at),
  blocking: false,
});

it.effect("a row carries what the thread asks, or at least how much", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const ask = Effect.fnUntraced(function* (thread: string, id: string, question: string) {
      const request = {
        id,
        nodeId: `node-${id}`,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: at,
      };
      const item = {
        id: `item-${id}`,
        type: "user_input_request",
        requestId: id,
        responseMode: "message",
        questions: [
          { id: "q", header: "Plan", question, options: [{ label: "Yes", description: "Go" }] },
        ],
      };
      yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES (${id}, ${thread}, ${request.nodeId}, 'user_input', 'pending', ${at}, ${JSON.stringify(request)})`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, node_id, ordinal, type, status, updated_at, payload_json)
        VALUES (${item.id}, ${thread}, ${request.nodeId}, 1, 'user_input_request', 'waiting', ${at}, ${JSON.stringify(item)})`;
    });
    const row = Effect.fnUntraced(function* (thread: string) {
      const [read] = yield* sql<{ readonly open: string }>`
        SELECT ${openRequestRows(sql)} AS open FROM (SELECT ${thread} AS thread_id) t`;
      return read!.open;
    });
    yield* ask("small", "a", "Ship it?");
    yield* ask("small", "b", "And the docs?");
    yield* ask("large", "c", "x".repeat(20_000));
    for (let index = 0; index < 9; index += 1) yield* ask("many", `m${index}`, "Which?");

    const small = withOpenRequests(summary("b"), yield* row("small"));
    assert.deepEqual(
      small?.open?.map(({ questions, responseMode }) => [questions?.[0]?.question, responseMode]),
      [
        ["Ship it?", "message"],
        ["And the docs?", "message"],
      ],
    );
    // A secret card is what the row names then, which these are not.
    const idsOnly = (id: string, json: string) => {
      const row = withOpenRequests(summary(id), json);
      assert.isUndefined(row?.open);
      return row?.openIds?.map(String);
    };
    assert.deepEqual(idsOnly("secret", yield* row("small")), ["a", "b"]);
    assert.deepEqual(idsOnly("c", yield* row("large")), ["c"]);
    assert.lengthOf(idsOnly("m8", yield* row("many")) ?? [], 9);
    assert.isNull(withOpenRequests(null, yield* row("quiet")));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
