import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command, ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { LEAD_THREAD_TAG } from "@t3tools/shared/leadThreads";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { groupSpawnedThread } from "./spawnGroup.ts";

const launch = Effect.fnUntraced(function* (
  tags: ReadonlyArray<string>,
  group: ThreadGroup | null,
) {
  const parentId = ThreadId.make("parent");
  const dispatched: Array<OrchestrationV2Command["type"]> = [];
  const joined: Array<string> = [];
  const parent = {
    id: parentId,
    title: "Checkout",
    tags,
    group,
    lineage: { rootThreadId: parentId, parentThreadId: null, relationshipToParent: null },
  };
  const threads = {
    getThreadShell: () => Effect.succeed(parent),
    dispatch: (command: OrchestrationV2Command) =>
      Effect.sync(() => {
        dispatched.push(command.type);
        return { replayed: false };
      }),
  } as unknown as ThreadManagementService["Service"];
  yield* groupSpawnedThread(
    { threadGroups: true } as unknown as McpInvocationScope,
    threads,
    parentId,
    ({ name }) => Effect.sync(() => joined.push(name)),
  );
  return { dispatched, joined };
});

it.effect("makes no group for a lead, and leaves every other launch as it was", () =>
  Effect.gen(function* () {
    const none = { dispatched: [], joined: [] };
    const made = { dispatched: ["thread.group.set"], joined: ["Checkout"] };
    const mine = { id: "mine", name: "Mine" } as unknown as ThreadGroup;

    assert.deepEqual(yield* launch([LEAD_THREAD_TAG], null), none);
    assert.deepEqual(yield* launch([LEAD_THREAD_TAG], mine), { dispatched: [], joined: ["Mine"] });
    assert.deepEqual(yield* launch([], null), made);

    vi.stubEnv("T3CODE_FEATURE_FLAGS", "lead_threads=false");
    assert.deepEqual(yield* launch([LEAD_THREAD_TAG], null), made);
  }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs()))),
);
