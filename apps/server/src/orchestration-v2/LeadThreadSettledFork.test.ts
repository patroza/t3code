import { assert, it } from "@effect/vitest";
import { LEAD_THREAD_TAG } from "@t3tools/shared/leadThreads";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { isAlreadyOpen, notesClosing } from "./LeadThreadSettledFork.ts";

const lead = {
  id: "lead",
  tags: [LEAD_THREAD_TAG],
  lineage: { relationshipToParent: null },
  settledOverride: "active",
};
const unsettle = { type: "thread.unsettle" };

it.effect("an open lead's wish to stay open is written while a request to close it waits", () =>
  Effect.gen(function* () {
    assert.isTrue(isAlreadyOpen(lead, unsettle));
    assert.isFalse(isAlreadyOpen({ ...lead, tags: [] }, unsettle), "a normal thread");
    assert.isFalse(isAlreadyOpen({ ...lead, settledOverride: "settled" }, unsettle));

    const waiting = yield* Deferred.make<void>();
    const turnEnds = yield* Deferred.make<void>();
    const request = yield* Effect.forkChild(
      notesClosing((_input: { readonly threadId: string }) =>
        Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Deferred.await(turnEnds))),
      )({ threadId: lead.id }),
    );
    yield* Deferred.await(waiting);
    assert.isFalse(isAlreadyOpen(lead, unsettle));
    yield* Deferred.succeed(turnEnds, undefined);
    yield* Fiber.join(request);
    assert.isTrue(isAlreadyOpen(lead, unsettle));
  }),
);
