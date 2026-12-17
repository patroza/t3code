import type { ThreadId } from "@t3tools/contracts";
import { ThreadGitCommitter } from "@t3tools/provider-core/server/ThreadGitCommitter";
import { gitCommitterForPerson } from "@t3tools/shared/identityMap";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as IdentityService from "./IdentityService.ts";

const make = Effect.gen(function* () {
  const identity = yield* IdentityService.IdentityService;
  const threads = yield* ProjectionStore.ProjectionStoreV2;

  // A thread's agent commits as the person who started it. A lookup that fails leaves the
  // checkout's own git identity in place rather than failing the turn.
  const resolve = Effect.fn("ThreadGitCommitter.resolve")(function* (threadId: string) {
    const thread = yield* threads
      .findThread(threadId as ThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    const personId = thread?.originSource?.personId;
    if (personId === undefined) return undefined;
    const person = (yield* identity.listMapPeople()).find(
      (candidate) => candidate.personId === personId,
    );
    return person === undefined ? undefined : gitCommitterForPerson(person);
  });

  return ThreadGitCommitter.of({ resolve });
});

export const layer = Layer.effect(ThreadGitCommitter, make);
