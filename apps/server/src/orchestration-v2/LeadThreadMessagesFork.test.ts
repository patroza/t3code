import { assert, it } from "@effect/vitest";
import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { LEAD_THREAD_TAG } from "@t3tools/shared/leadThreads";
import { snoozeTellMessageId } from "@t3tools/shared/questionSnooze";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { readLeadMessages } from "./LeadThreadMessagesFork.ts";
import { readLeadSince } from "./LeadThreadReturnFork.ts";

const threadId = ThreadId.make("lead");

it.effect("finds the user's conversation behind hundreds of turns its threads started", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const items = new Map<string, object>();
    let ordinal = 0;
    const add = Effect.fnUntraced(function* (
      run: number,
      type: string,
      text: string,
      over: object = {},
      inline = 0,
    ) {
      ordinal += 1;
      const id = `item-${ordinal}`;
      const item = { id, type, text, runId: `run-${run}`, ordinal, status: "completed", ...over };
      items.set(id, item);
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json, inline_work_output)
        VALUES (${id}, ${threadId}, ${`run-${run}`}, ${ordinal}, ${type}, 'completed',
          '2026-12-25T00:00:00.000Z', ${JSON.stringify(item)}, ${inline})`;
      return TurnItemId.make(id);
    });
    const tool = (toolName: string, output: object) => ({ toolName, input: {}, output });

    yield* add(1, "user_message", "ship it", { createdBy: "user", messageId: "message:1" });
    yield* add(1, "assistant_message", "Looking.");
    yield* add(1, "assistant_message", "Shipped.");
    yield* add(2, "user_message", "and the docs?", { createdBy: "user" });
    yield* add(2, "assistant_message", "Note to self: told them.");
    const sent = tool("mcp__t3-code__send_to_user", { sentMessage: "Docs are up" });
    yield* add(2, "dynamic_tool", "Docs are up", sent, 1);
    for (let run = 3; run < 400; run += 1) {
      yield* add(run, "user_message", "a thread finished", { createdBy: "agent" });
      // Reads like a sent message, but another tool returned it.
      const read = tool("mcp__t3-code__t3_thread_read", { text: "sentMessage" });
      yield* add(run, "dynamic_tool", "read", read, 1);
      yield* add(run, "assistant_message", "Nothing for the user.");
    }
    yield* add(400, "user_message", "postponed", {
      createdBy: "agent",
      messageId: snoozeTellMessageId("card"),
    });
    const oldestLoaded = yield* add(400, "user_message", "a thread finished", {
      createdBy: "agent",
    });

    const read = (beforeItemId: TurnItemId) =>
      readLeadMessages(
        ({ itemId }) =>
          Effect.succeed({ item: items.get(itemId) as unknown as OrchestrationV2TurnItem }),
        { threadId, beforeItemId },
      ).pipe(
        Effect.map((rows) =>
          rows.map(({ item }) => (item as unknown as { readonly text: string }).text),
        ),
      );
    assert.deepEqual(yield* read(oldestLoaded), [
      "ship it",
      "Shipped.",
      "and the docs?",
      "Docs are up",
      "postponed",
    ]);
    assert.deepEqual(yield* read(TurnItemId.make("item-4")), ["ship it", "Shipped."]);
    assert.deepEqual(yield* read(TurnItemId.make("item-1")), []);

    for (let run = 401; run < 430; run += 1) {
      yield* add(run, "user_message", `question ${run}`, { createdBy: "user" });
      yield* add(run, "assistant_message", `answer ${run}`);
    }
    const last = yield* read(yield* add(430, "user_message", "wake", { createdBy: "agent" }));
    assert.lengthOf(last, 40);
    assert.deepEqual(last.slice(-2), ["question 429", "answer 429"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("reads when an existing lead was tagged from its events", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    let version = 0;
    const add = (type: string, at: string, tags: ReadonlyArray<string> = []) => {
      version += 1;
      return sql`INSERT INTO orchestration_events
        (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind,
          payload_json, metadata_json, application_event_version)
        VALUES (${`event-${version}`}, 'thread', ${threadId}, ${version}, ${type}, ${at}, 'user',
          ${JSON.stringify({ tags })}, '{}', 2)`;
    };
    const tagged = "thread.tags-updated";
    yield* add("thread.created", "2026-12-20T00:00:00.000Z");
    assert.isNull(yield* readLeadSince(threadId));
    yield* add(tagged, "2026-12-25T08:00:00.000Z", [LEAD_THREAD_TAG]);
    yield* add(tagged, "2026-12-25T09:00:00.000Z", ["mine"]);
    yield* add(tagged, "2026-12-25T10:00:00.000Z", ["mine", LEAD_THREAD_TAG]);
    // Another tag later does not make it a lead anew.
    yield* add(tagged, "2026-12-25T11:00:00.000Z", [LEAD_THREAD_TAG]);
    for (let run = 0; run < 1_200; run += 1) yield* add("run.updated", "2026-12-25T12:00:00.000Z");
    const read = yield* Effect.forkChild(readLeadSince(threadId));
    yield* TestClock.adjust("1 second");
    assert.equal(yield* Fiber.join(read), "2026-12-25T10:00:00.000Z");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
