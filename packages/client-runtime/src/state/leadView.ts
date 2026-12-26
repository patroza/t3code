/**
 * Fork: which copy of a lead this app holds, and which it wants. The server sends a lead without the
 * content of its hidden rows (shared/src/leadView.ts) until the user asks to see the lead's own work.
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { isLeadViewLogId } from "@t3tools/shared/leadView";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";

import { threadKey } from "./entities.ts";
import {
  mergeOlderHistoryIntoProjection,
  mergeOlderMessagesIntoProjection,
  mergeOlderSubagentsIntoProjection,
  type ThreadHistoryMeta,
} from "./threadHistoryMerge.ts";
import type { EnvironmentThreadState } from "./threadState.ts";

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

type Loaded = Pick<EnvironmentThreadState, "data" | "history">;

const rowsOf = (state: Loaded) =>
  Option.match(state.data, { onNone: () => [], onSome: (data) => data.visibleTurnItems });

/**
 * Puts the older pages of `before` in front of `now`. Pages are always whole, unlike the rows from
 * `firstSmallOrdinal` on, so nothing without content comes along.
 */
function withOlderPages<State extends Loaded>(
  now: State,
  before: Loaded,
  firstSmallOrdinal: number,
): State {
  const first = rowsOf(now)[0]?.item.ordinal;
  if (first === undefined || first > firstSmallOrdinal || Option.isNone(before.data)) return now;
  const older = before.data.value;
  return {
    ...now,
    data: Option.map(now.data, (data) =>
      mergeOlderMessagesIntoProjection(
        mergeOlderSubagentsIntoProjection(
          mergeOlderHistoryIntoProjection(
            data,
            older.visibleTurnItems.filter(({ item }) => item.ordinal < first),
          ),
          older.subagents,
        ),
        older.messages,
      ),
    ),
    history: {
      ...now.history,
      historyCursor: before.history.historyCursor,
      hasMoreHistory: before.history.hasMoreHistory,
      expanded: true,
    },
  };
}

/** environmentThreads.ts's hooks for one thread's sync. */
export function leadViewSync<State extends Loaded>(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  state: SubscriptionRef.SubscriptionRef<State>,
  enabled: boolean,
) {
  const key = threadKey({ environmentId, threadId });
  /** Where the rows start that came with the small view. Older ones came as pages. */
  let firstSmall: { readonly id: string; readonly ordinal: number } | undefined;
  // What the user had scrolled through, while the whole copy that replaces it is on its way.
  let before: State | undefined;
  const arrived = Effect.runSync(Queue.unbounded<State>());
  return {
    /** After a stream that failed, the whole thread, as before this view existed. */
    subscribeInput: (failures: number) => {
      if (!enabled) return {};
      if (failures === 0 && !wantsWork.has(key)) return { leadView: true as const };
      const now = SubscriptionRef.getUnsafe(state);
      if (holdsSmall.has(key) && now.history.expanded) before = now;
      return {};
    },
    /**
     * The arguments that install a snapshot. A whole copy that reaches back to the older pages
     * comes with them in one step: a moment without them, and the list loses its place.
     */
    install: <Options extends { readonly history?: ThreadHistoryMeta }>(
      projection: OrchestrationV2ThreadProjection,
      options: Options,
    ): [OrchestrationV2ThreadProjection, Options] => {
      if (before === undefined || firstSmall === undefined || options.history === undefined) {
        return [projection, options];
      }
      const now = { data: Option.some(projection), history: options.history };
      const joined =
        (before.history.gaps?.length ?? 0) > 0
          ? now
          : withOlderPages(now, before, firstSmall.ordinal);
      if (joined === now || Option.isNone(joined.data)) return [projection, options];
      before = undefined;
      return [joined.data.value, { ...options, history: joined.history }];
    },
    /** Which copy the thread now is. After it was applied, so that its rows are there. */
    holds: (eventLogId: string | undefined) => {
      const small = isLeadViewLogId(eventLogId);
      const now = SubscriptionRef.getUnsafe(state);
      if (small && !now.history.expanded) {
        const item = rowsOf(now)[0]?.item;
        firstSmall = item && { id: item.id, ordinal: item.ordinal };
      }
      if (small || before === undefined) return change(holdsSmall, key, small);
      Queue.offerUnsafe(arrived, before);
      before = undefined;
    },
    /**
     * The same when turns since then left a piece in between, which loads as a page first. If that
     * fails, the newest page is what the user gets.
     */
    restoreHistory: <E, R>(loadEarlier: (throughEntryId: string) => Effect.Effect<unknown, E, R>) =>
      Queue.take(arrived).pipe(
        Effect.flatMap((earlier) => {
          const start = firstSmall;
          const oldest = rowsOf(earlier)[0]?.item.id;
          if (start === undefined || (earlier.history.gaps?.length ?? 0) > 0) {
            return oldest === undefined ? Effect.void : Effect.exit(loadEarlier(oldest));
          }
          const reaches =
            (rowsOf(SubscriptionRef.getUnsafe(state))[0]?.item.ordinal ?? 0) <= start.ordinal;
          return (reaches ? Effect.void : Effect.exit(loadEarlier(start.id))).pipe(
            Effect.andThen(
              SubscriptionRef.update(state, (now) => withOlderPages(now, earlier, start.ordinal)),
            ),
          );
        }),
        Effect.andThen(Effect.sync(() => change(holdsSmall, key, false))),
        Effect.forever,
      ),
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
