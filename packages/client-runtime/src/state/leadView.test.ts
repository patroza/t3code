import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { threadKey } from "./entities.ts";
import { holdsSmallViewAtom, leadViewSync, workShownAtom } from "./leadView.ts";

const ref = { environmentId: EnvironmentId.make("m"), threadId: ThreadId.make("lead") };
const key = threadKey(ref);

it.effect("asks for a lead's own work once, and hides it again without a reload", () =>
  Effect.gen(function* () {
    const registry = AtomRegistry.make();
    const shown = workShownAtom(key);
    const unmount = [registry.mount(shown), registry.mount(holdsSmallViewAtom(key))];
    const sync = leadViewSync(ref.environmentId, ref.threadId);
    const reloads = yield* Queue.unbounded<void>();
    const following = yield* Effect.forkChild(
      sync.resubscribe.pipe(Stream.runForEach(() => Queue.offer(reloads, undefined))),
      { startImmediately: true },
    );
    yield* Effect.yieldNow;

    assert.deepEqual(sync.subscribeInput(0), { leadView: true });
    assert.deepEqual(sync.subscribeInput(1), {}, "after a failure the whole thread is asked for");
    sync.holds("lead:log");
    assert.isTrue(registry.get(holdsSmallViewAtom(key)));

    registry.set(shown, true);
    assert.isTrue(registry.get(shown));
    yield* Queue.take(reloads);
    assert.deepEqual(sync.subscribeInput(0), {});
    // The server's whole copy arrived.
    sync.holds("log");
    assert.isFalse(registry.get(holdsSmallViewAtom(key)));

    registry.set(shown, false);
    registry.set(shown, true);
    yield* Effect.yieldNow;
    assert.equal(yield* Queue.size(reloads), 0, "the whole copy is still here");
    registry.set(shown, false);
    yield* Fiber.interrupt(following);
    for (const stop of unmount) stop();
  }),
);
