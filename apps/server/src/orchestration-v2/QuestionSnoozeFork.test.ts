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
    const kept = snoozeTag(id("1"), indefinite, "last");
    // What the wire takes for a tag.
    assert.isAtMost(kept.length, 64);
    // The same time as the last choice, with another one between them.
    const first = snoozeTag(id("1"), indefinite, "first");
    const then = snoozeTag(id("1"), 5 * MINUTE, "then");
    const tags = ["mine", first, then, snoozeTag(id("2"), 9 * MINUTE, "over"), kept];
    assert.strictEqual(new Set(tags).size, 5);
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
        [tags[3]!, false],
      ],
    );
  }),
);

const tagsOf = (minutes: number) => [snoozeTag(id("2"), minutes * MINUTE, "once")];
const tagged = (tags: ReadonlyArray<string>) =>
  ({
    type: "thread.tags-updated",
    threadId,
    payload: { tags },
  }) as unknown as OrchestrationV2DomainEvent;

it.effect("says once when a question is due, also one that was due while the server was off", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(10 * MINUTE);
    const due: Array<readonly [string, number]> = [];
    const missed = { id: ThreadId.make("missed"), tags: tagsOf(4) };
    let reads = 0;
    const clock = makeSnoozeClock(
      {
        getShellSnapshot: () =>
          Effect.suspend(() =>
            (reads += 1) === 1 ? Effect.fail("busy") : Effect.succeed({ threads: [missed] }),
          ),
      } as unknown as ProjectionStoreV2["Service"],
      (thread, until) => Effect.sync(() => due.push([thread, until])),
    );
    yield* Effect.forkChild(clock.run);
    // The first read failed.
    yield* TestClock.adjust(MINUTE);
    assert.deepEqual(due, [["missed", 4 * MINUTE]]);

    yield* clock.note(tagged(tagsOf(20)));
    yield* TestClock.adjust(8 * MINUTE);
    assert.lengthOf(due, 1);
    yield* TestClock.adjust(2 * MINUTE);
    assert.deepEqual(due.slice(1), [["child", 20 * MINUTE]]);

    // Another tag changes in the moment between coming due and being said, and once more after.
    yield* clock.note(tagged([...tagsOf(20), ...tagsOf(20.9)]));
    yield* clock.note(tagged([...tagsOf(20), ...tagsOf(20.9), "fork:away:1"]));
    yield* TestClock.adjust(MINUTE);
    yield* clock.note(tagged([...tagsOf(20), ...tagsOf(20.9)]));
    yield* TestClock.adjust(MINUTE);
    assert.deepEqual(due.slice(2), [["child", 20.9 * MINUTE]]);

    // Brought back early, so nothing is due.
    yield* clock.note(tagged(tagsOf(40)));
    yield* clock.note(tagged([]));
    yield* TestClock.adjust(60 * MINUTE);
    assert.lengthOf(due, 3);
  }),
);
