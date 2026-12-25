import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { awayTag, LEAD_THREAD_TAG } from "@t3tools/shared/leadThreads";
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
  readonly authored?: number;
  readonly news?: ReadonlyArray<{ readonly parent: string; readonly at: number }>;
  readonly opened?: boolean;
  readonly flags?: string;
}) =>
  leadAwayTags(
    {
      getThreadShell: () =>
        Effect.succeed({
          latestUserAuthoredMessageAt:
            input.authored === undefined ? null : DateTime.makeUnsafe(input.authored),
        } as OrchestrationV2ThreadShell),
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

it.effect("records when the user was last at a lead they return to after hours with news", () =>
  Effect.gen(function* () {
    const away = [LEAD_THREAD_TAG, awayTag(at(12))];
    assert.deepEqual(yield* visit({ visited: at(12) }), away);
    // The latest of what they read, opened and wrote.
    assert.deepEqual(yield* visit({ visited: at(20), openedAt: at(12) }), away);
    assert.deepEqual(yield* visit({ visited: at(20), authored: at(12) }), away);
    // A used offer makes way for the next absence.
    const earlier = [LEAD_THREAD_TAG, awayTag(at(40))];
    assert.deepEqual(yield* visit({ tags: earlier, visited: at(12), authored: at(39) }), away);
    // One they never caught up from keeps its moment.
    assert.isNull(yield* visit({ tags: earlier, visited: at(12) }));

    assert.isNull(yield* visit({ visited: at(1) }));
    assert.isNull(yield* visit({ visited: at(12), openedAt: at(1) }));
    assert.isNull(yield* visit({ visited: null }));
    assert.isNull(yield* visit({ visited: at(12), news: [{ parent: "other", at: at(5) }] }));
    assert.isNull(yield* visit({ visited: at(12), news: [{ parent: "lead", at: at(13) }] }));
    assert.isNull(yield* visit({ tags: [], visited: at(12) }));
    assert.isNull(yield* visit({ visited: at(12), flags: "lead_threads=false" }));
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
