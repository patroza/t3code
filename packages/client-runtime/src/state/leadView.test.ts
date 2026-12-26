import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { threadKey } from "./entities.ts";
import { holdsSmallViewAtom, leadViewSync, workShownAtom } from "./leadView.ts";
import { v2MessageRow, v2Projection } from "./orchestrationV2TestFixtures.ts";
import type { EnvironmentThreadState } from "./threadState.ts";

const ref = { environmentId: EnvironmentId.make("m"), threadId: ThreadId.make("lead") };
const key = threadKey(ref);

/** Rows by ordinal; `scrolled` once older pages are in front of the newest. */
const thread = (ordinals: ReadonlyArray<number>, text: string, scrolled = false) =>
  ({
    data: Option.some({
      ...v2Projection,
      visibleTurnItems: ordinals.map((ordinal) => v2MessageRow(`${text} ${ordinal}`, ordinal)),
      turnItems: ordinals.map((ordinal) => v2MessageRow(`${text} ${ordinal}`, ordinal).item),
    }),
    history: {
      historyCursor: scrolled ? "before 1" : "before window",
      hasMoreHistory: true,
      loading: false,
      error: null,
      expanded: scrolled,
      latestLocalTurnOrdinal: null,
    },
  }) as unknown as EnvironmentThreadState;
const texts = (state: EnvironmentThreadState) =>
  Option.getOrThrow(state.data).visibleTurnItems.map(({ item }) =>
    "text" in item ? item.text : null,
  );

it.effect("asks for a lead's own work once, and hides it again without a reload", () =>
  Effect.gen(function* () {
    const registry = AtomRegistry.make();
    const shown = workShownAtom(key);
    const unmount = [registry.mount(shown), registry.mount(holdsSmallViewAtom(key))];
    const state = yield* SubscriptionRef.make(thread([5, 6], "empty"));
    const sync = leadViewSync(ref.environmentId, ref.threadId, state, true);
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

it.effect("shows the work with the pages the user had scrolled through still in place", () =>
  Effect.gen(function* () {
    const registry = AtomRegistry.make();
    const small = holdsSmallViewAtom(key);
    const unmount = [registry.mount(workShownAtom(key)), registry.mount(small)];
    // Rows 5 and 6 came without content; the user then scrolled up to row 1.
    const state = yield* SubscriptionRef.make(thread([5, 6], "empty"));
    const sync = leadViewSync(ref.environmentId, ref.threadId, state, true);
    sync.holds("lead:log");
    yield* SubscriptionRef.set(state, thread([1, 2, 3, 4, 5, 6, 7, 8, 9], "page", true));
    registry.set(workShownAtom(key), true);
    assert.deepEqual(sync.subscribeInput(0), {});

    const asked = yield* Deferred.make<string>();
    const restoring = yield* Effect.forkChild(
      sync.restoreHistory((entry) =>
        Effect.suspend(() => {
          assert.isTrue(registry.get(small), "not shown before the pages are back");
          Deferred.doneUnsafe(asked, Effect.succeed(entry));
          return SubscriptionRef.set(state, thread([5, 6, 7, 8, 9], "whole", true));
        }),
      ),
    );
    const shown = yield* Deferred.make<void>();
    const unsubscribe = registry.subscribe(small, (value) => {
      if (!value) Deferred.doneUnsafe(shown, Effect.void);
    });
    // Newer turns pushed rows 5 to 7 out of the whole copy's window.
    yield* SubscriptionRef.set(state, thread([8, 9], "whole"));
    sync.holds("log");
    yield* Deferred.await(shown);
    assert.equal(yield* Deferred.await(asked), "empty 5", "only the piece between");
    const now = yield* SubscriptionRef.get(state);
    assert.deepEqual(texts(now), [
      "page 1",
      "page 2",
      "page 3",
      "page 4",
      "whole 5",
      "whole 6",
      "whole 7",
      "whole 8",
      "whole 9",
    ]);
    assert.equal(now.history.historyCursor, "before 1");

    unsubscribe();
    yield* Fiber.interrupt(restoring);
    registry.set(workShownAtom(key), false);
    for (const stop of unmount) stop();
  }),
);

it.effect("installs the whole copy together with those pages when it reaches them", () =>
  Effect.gen(function* () {
    const registry = AtomRegistry.make();
    const state = yield* SubscriptionRef.make(thread([5, 6], "empty"));
    const sync = leadViewSync(ref.environmentId, ref.threadId, state, true);
    sync.holds("lead:log");
    yield* SubscriptionRef.set(state, thread([1, 2, 3, 4, 5, 6, 7], "page", true));
    registry.set(workShownAtom(key), true);
    sync.subscribeInput(0);
    const whole = thread([5, 6, 7], "whole");
    const [projection, { history }] = sync.install(Option.getOrThrow(whole.data), {
      history: whole.history,
    });
    assert.deepEqual(texts({ ...whole, data: Option.some(projection) }), [
      "page 1",
      "page 2",
      "page 3",
      "page 4",
      "whole 5",
      "whole 6",
      "whole 7",
    ]);
    assert.equal(history.historyCursor, "before 1");
    sync.holds("log");
    assert.isFalse(registry.get(holdsSmallViewAtom(key)));
    registry.set(workShownAtom(key), false);
  }),
);
