import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { snoozedUntil, snoozeTag } from "@t3tools/shared/questionSnooze";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import type { OrchestratorV2 } from "./Orchestrator.ts";
import type { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { dropStaleSnoozes, makeSnoozeClock } from "./QuestionSnoozeFork.ts";

const threadId = ThreadId.make("child");
const MINUTE = 60_000;
// The longest ids are an agent's own: they repeat its turn's and its request's.
const id = (last: string) =>
  `runtime-request:provider:codex:provider-turn:${"t".repeat(80)}:native-request:7:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee${last}`;

it.effect("a snooze goes with its question and with a later choice, and nothing else does", () =>
  Effect.gen(function* () {
    const indefinite = Date.parse("9999-12-31T23:59:59.000Z");
    const kept = snoozeTag(id("1"), indefinite);
    // What the wire takes for a tag.
    assert.isAtMost(kept.length, 64);
    const tags = ["mine", snoozeTag(id("1"), 5 * MINUTE), snoozeTag(id("2"), 9 * MINUTE), kept];
    assert.strictEqual(snoozedUntil({ tags }, id("1")), indefinite);
    const dispatched: Array<OrchestrationV2Command> = [];
    yield* dropStaleSnoozes(
      {
        dispatch: (command: OrchestrationV2Command) =>
          Effect.sync(() => void dispatched.push(command)),
      } as unknown as OrchestratorV2["Service"],
      {
        getThreadRecords: () =>
          Effect.succeed({ thread: { tags }, runtimeRequests: [{ id: id("1") }] }),
      } as unknown as ProjectionStoreV2["Service"],
      {
        type: "runtime-request.updated",
        id: "event",
        threadId,
        payload: { status: "resolved" },
      } as unknown as OrchestrationV2DomainEvent,
    );
    assert.deepEqual(
      dispatched.map(
        (command) => command.type === "thread.tag.set" && [command.tag, command.tagged],
      ),
      [
        [tags[1]!, false],
        [tags[2]!, false],
      ],
    );
  }),
);

it.effect("says once when a question is due, also one that was due while the server was off", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(10 * MINUTE);
    const due: Array<readonly [string, number]> = [];
    const missed = { id: ThreadId.make("missed"), tags: [snoozeTag(id("1"), 4 * MINUTE)] };
    const clock = makeSnoozeClock(
      {
        getShellSnapshot: () => Effect.succeed({ threads: [missed] }),
      } as unknown as ProjectionStoreV2["Service"],
      (thread, until) => Effect.sync(() => due.push([thread, until])),
    );
    yield* Effect.forkChild(clock.run);
    yield* TestClock.adjust(1);
    assert.deepEqual(due, [["missed", 4 * MINUTE]]);

    const tagged = (tags: ReadonlyArray<string>) =>
      clock.note({
        type: "thread.tags-updated",
        threadId,
        payload: { tags },
      } as unknown as OrchestrationV2DomainEvent);
    yield* tagged([snoozeTag(id("2"), 20 * MINUTE)]);
    yield* TestClock.adjust(9 * MINUTE);
    assert.lengthOf(due, 1);
    yield* TestClock.adjust(2 * MINUTE);
    assert.deepEqual(due.slice(1), [["child", 20 * MINUTE]]);

    // Brought back early, so nothing is due.
    yield* tagged([snoozeTag(id("2"), 40 * MINUTE)]);
    yield* tagged([]);
    yield* TestClock.adjust(60 * MINUTE);
    assert.lengthOf(due, 2);
  }),
);
