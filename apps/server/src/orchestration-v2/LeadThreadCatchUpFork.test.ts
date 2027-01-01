import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { awayTag, breakTag, caughtUpTag, LEAD_THREAD_TAG } from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { leadAwayTags } from "./LeadThreadCatchUpFork.ts";
import type { ActiveThreadListEntry } from "./ProjectionStore.ts";

const HOUR = 3_600_000;
const now = Date.parse("2026-12-25T09:00:00.000Z");
const at = (hoursAgo: number) => now - hoursAgo * HOUR;

const visit = (input: {
  readonly tags?: ReadonlyArray<string>;
  readonly visited: number | null;
  readonly openedAt?: number;
  readonly written?: ReadonlyArray<number>;
  readonly news?: ReadonlyArray<{ readonly parent: string; readonly at: number }>;
  readonly opened?: boolean;
  readonly flags?: string;
}) =>
  leadAwayTags(
    {
      listActiveThreads: () =>
        Effect.succeed(
          (input.news ?? [{ parent: "lead", at: at(5) }]).map(
            (news) =>
              ({
                id: ThreadId.make("child"),
                lineage: { parentThreadId: ThreadId.make(news.parent) },
                updatedAt: DateTime.makeUnsafe(news.at),
              }) as ActiveThreadListEntry,
          ),
        ),
    },
    (_threadId, afterMs) =>
      Effect.succeed((input.written ?? []).filter((writtenMs) => writtenMs > afterMs)),
    {
      id: ThreadId.make("lead"),
      tags: input.tags ?? [LEAD_THREAD_TAG],
      lineage: { relationshipToParent: null },
      lastVisitedAt: input.visited === null ? null : DateTime.makeUnsafe(input.visited),
      opens: input.openedAt === undefined ? null : { openedAt: input.openedAt },
    } as unknown as OrchestrationV2AppThread,
    input.opened ?? true,
    DateTime.makeUnsafe(now),
  ).pipe(
    Effect.provideService(HostProcess.Environment, { T3CODE_FEATURE_FLAGS: input.flags ?? "" }),
  );

const away = (startMs: number, leftMs: number, backMs: number, offered = true) => [
  LEAD_THREAD_TAG,
  breakTag({ startMs, leftMs, backMs }),
  ...(offered ? [awayTag(leftMs)] : []),
];

it.effect("records the last real break, also when a card was answered before the visit", () =>
  Effect.gen(function* () {
    const night = away(at(12), at(12), now);
    assert.deepEqual(yield* visit({ visited: at(12) }), night);
    // The latest of what they read, opened and wrote.
    assert.deepEqual(yield* visit({ visited: at(20), openedAt: at(12) }), night);
    assert.deepEqual(yield* visit({ visited: at(13), written: [at(12)] }), night);
    // Woke up in the needs-you list: the night ended with the first answer, not with this visit.
    assert.deepEqual(
      yield* visit({ visited: at(13), written: [at(12), at(1), at(0.5)] }),
      away(at(12), at(12), at(1)),
    );
    // Nothing happened: the menu knows the break, but nothing is offered.
    assert.deepEqual(
      yield* visit({ visited: at(12), news: [{ parent: "other", at: at(5) }] }),
      away(at(12), at(12), now, false),
    );

    assert.isNull(yield* visit({ visited: at(1) }));
    assert.isNull(yield* visit({ visited: at(12), openedAt: at(1) }));
    assert.isNull(yield* visit({ visited: null }));
    assert.isNull(yield* visit({ tags: [], visited: at(12) }));
    assert.isNull(yield* visit({ visited: at(12), flags: "lead_threads=false" }));
  }),
);

it.effect("keeps the night when the user only looked in, until they got a summary", () =>
  Effect.gen(function* () {
    const morning = away(at(14), at(14), at(4.5));
    // Half an hour in the morning, back at noon.
    const noon = yield* visit({ tags: morning, visited: at(4) });
    assert.deepEqual(noon, away(at(14), at(4), now));
    // Dismissed, and no news since: no button, but the night is not lost.
    assert.deepEqual(
      yield* visit({
        tags: away(at(14), at(14), at(4.5), false),
        visited: at(4),
      }),
      away(at(14), at(4), now, false),
    );
    // A whole day of work in the lead lies between.
    assert.deepEqual(
      yield* visit({ tags: away(at(40), at(40), at(30)), visited: at(12) }),
      away(at(12), at(12), now),
    );
    const caughtUp = caughtUpTag(at(4.2));
    assert.deepEqual(yield* visit({ tags: [...morning, caughtUp], visited: at(4) }), [
      LEAD_THREAD_TAG,
      caughtUp,
      breakTag({ startMs: at(4), leftMs: at(4), backMs: now }),
    ]);
  }),
);

it.effect("does not take someone who kept the lead open for away when news lands", () =>
  Effect.gen(function* () {
    const landed = [{ parent: "lead", at: now - 1_000 }];
    assert.isNull(yield* visit({ visited: at(12), opened: false, news: landed }));
    assert.isNotNull(yield* visit({ visited: at(12), opened: false }));
    assert.isNotNull(yield* visit({ visited: at(12), opened: true, news: landed }));
  }),
);
