/**
 * Fork: which copy of a lead this app holds, and which it wants. The server sends a lead without the
 * content of its hidden rows (shared/src/leadView.ts) until the user asks to see the lead's own work.
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isLeadViewLogId } from "@t3tools/shared/leadView";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";

import { threadKey } from "./entities.ts";

// Read by the sync of every thread, which runs outside any atom registry.
const wantsWork = new Set<string>();
const holdsSmall = new Set<string>();
const listeners = new Map<string, Set<() => void>>();

const change = (keys: Set<string>, key: string, on: boolean) => {
  if (keys.has(key) === on) return;
  if (on) keys.add(key);
  else keys.delete(key);
  for (const listener of listeners.get(key) ?? []) listener();
};

const listen = (key: string, listener: () => void) => {
  const mine = listeners.get(key) ?? new Set();
  listeners.set(key, mine.add(listener));
  return () => {
    mine.delete(listener);
    if (mine.size === 0 && listeners.get(key) === mine) listeners.delete(key);
  };
};

const flagAtom = (keys: Set<string>) => (key: string) =>
  Atom.make((get) => {
    get.addFinalizer(listen(key, () => get.setSelf(keys.has(key))));
    return keys.has(key);
  });

/** Whether the held copy lacks the content of hidden rows. */
export const holdsSmallViewAtom = Atom.family(flagAtom(holdsSmall));

/** Until the app reloads: whether the user asked to see this lead's own work. */
export const workShownAtom = Atom.family((key: string) => {
  const read = flagAtom(wantsWork)(key);
  return Atom.writable(
    (get) => get(read),
    (_ctx, shown: boolean) => change(wantsWork, key, shown),
  );
});

/** environmentThreads.ts's hooks for one thread's sync. */
export function leadViewSync(environmentId: EnvironmentId, threadId: ThreadId) {
  const key = threadKey({ environmentId, threadId });
  return {
    /** After a stream that failed, the whole thread, as before this view existed. */
    subscribeInput: (failures: number) =>
      failures > 0 || wantsWork.has(key) ? {} : { leadView: true as const },
    holds: (eventLogId: string | undefined) => change(holdsSmall, key, isLeadViewLogId(eventLogId)),
    /** Emits when the user asks for more than the held copy has. Hiding it again needs nothing. */
    resubscribe: Stream.callback<void>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          let wanted = wantsWork.has(key);
          return listen(key, () => {
            if (wanted === wantsWork.has(key)) return;
            wanted = !wanted;
            if (wanted && holdsSmall.has(key)) Queue.offerUnsafe(queue, undefined);
          });
        }),
        (stop) => Effect.sync(stop),
      ).pipe(Effect.asVoid),
    ),
  };
}
