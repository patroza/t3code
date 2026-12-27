import { assert, it } from "@effect/vitest";
import { ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { ServerSettingsService } from "../serverSettings.ts";
import { noteRelease, ownerAfterRelease } from "./BackgroundCompactionReleaseFork.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";

const start = { appThreadId: "thread", providerThreadId: "provider-thread" };
const prepared = { nativeThreadId: "copy", sourceNativeThreadId: "source", cutPoint: "cut" };

it.effect.each([
  { name: "stays after an idle release", reason: "idle_timeout", keeps: true, left: true },
  {
    name: "goes when its session was closed for another reason",
    reason: "manual_shutdown",
    keeps: true,
    left: false,
  },
  {
    name: "goes when the provider cannot apply it later",
    reason: "idle_timeout",
    keeps: false,
    left: false,
  },
  {
    name: "goes with its archived thread, also after the release",
    reason: "idle_timeout",
    keeps: true,
    archived: true,
    left: false,
  },
] as const)("a finished compaction $name", ({ reason, keeps, left, ...row }) =>
  Effect.gen(function* () {
    const providerSessionId = ProviderSessionId.make("session");
    const discardedBy: Array<string> = [];
    const owner = (name: string) => ({
      applyPreparedCompaction: () => Effect.succeed(null),
      discardPreparedCompaction: () => Effect.sync(() => void discardedBy.push(name)),
    });
    const runtime = {
      ...owner("session"),
      providerSessionId,
      ...(keeps ? { keepPreparedCompaction: () => Effect.succeed(owner("kept")) } : {}),
    };
    const compactions = yield* BackgroundCompactionService.BackgroundCompactions;
    const source = { ...start, providerSessionId, sourceNativeThreadId: "source" };
    yield* compactions.reserve(start as never);
    yield* compactions.begin(start as never, source as never);
    yield* compactions.finish(
      source as never,
      prepared,
      yield* ownerAfterRelease(runtime, prepared),
    );

    yield* noteRelease(runtime, reason);
    const event = (type: string, payload: object) =>
      ({ type, threadId: "thread", payload }) as unknown as OrchestrationV2DomainEvent;
    const events = [
      event("provider-session.updated", { id: providerSessionId, status: "stopped" }),
      ...("archived" in row ? [event("thread.archived", {})] : []),
    ];
    yield* Effect.gen(function* () {
      const service = yield* BackgroundCompactionService.make;
      const seen = yield* Deferred.make<void>();
      yield* service.start(
        Stream.fromIterable(events).pipe(
          Stream.concat(Stream.drain(Stream.fromEffect(Deferred.succeed(seen, undefined)))),
        ),
      );
      yield* Deferred.await(seen);
      const copy = yield* compactions.ready(start.providerThreadId as never);
      assert.equal(copy !== undefined, left);
    }).pipe(
      Effect.scoped,
      Effect.provideService(ProjectionStoreV2, {} as never),
      Effect.provideService(ProviderSessionManagerV2, {} as never),
      Effect.provideService(ServerSettingsService, {
        streamChanges: Stream.never,
        getSettings: Effect.succeed({ backgroundCompactionEnabled: true }),
      } as never),
    );
    // Dropped above, or by the server's own stop: the file never outlives its use.
    assert.deepEqual(discardedBy, [keeps ? "kept" : "session"]);
  }).pipe(Effect.provide(BackgroundCompactionService.layer)),
);
