/**
 * Fork: keeps a lead's conversation on screen while its thread refreshes. A lead's threads wake it
 * so often that a refresh usually moves the loaded page past every message the user can see.
 */
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { parseThreadKey } from "./entities.ts";
import { persistQuery, type QueryPersistence } from "./queryPersistence.ts";

type Rows = ReadonlyArray<OrchestrationV2ProjectedTurnItem>;

const NO_ROWS: Rows = [];
const MAX_KEPT_LEADS = 20;
const MAX_KEPT_ROWS = 40;

/** How long a lead that already shows messages refreshes in silence. */
export const LEAD_SYNC_SHOW_DELAY_MS = 2_000;

/**
 * `useDelayedStatus` arguments for a thread's sync state. A `quiet` refresh has its own key, so
 * its longer wait starts afresh when the thread was still loading a moment ago.
 */
export const leadSyncStatus = <Status>(
  quiet: boolean,
  key: string,
  status: Status | null,
  showDelayMs?: number,
): readonly [key: string, status: Status | null, showDelayMs: number | undefined] =>
  quiet ? [`${key}:refresh`, status, LEAD_SYNC_SHOW_DELAY_MS] : [key, status, showDelayMs];

const answers = persistQuery(Schema.Array(OrchestrationV2ProjectedTurnItem));
const decodeKey = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.Struct({ threadId: Schema.String })])),
);

/** One saved answer per lead: the page it was asked for has usually moved on by the next visit. */
const leadKey = (queryKey: string) => {
  const [label, { threadId }] = decodeKey(queryKey);
  return `${label}:${threadId}`;
};

export const leadMessagesPersistence: QueryPersistence<Rows> = {
  load: (environmentId, key) => answers.load(environmentId, leadKey(key)),
  save: (environmentId, key, rows) => answers.save(environmentId, leadKey(key), rows),
};

/** The conversation just before the loaded page, which can hold none of it. */
export function createLeadConversation<E>(input: {
  /** False for a thread that shows its whole timeline. */
  readonly hidesWorkAtom: (key: string) => Atom.Atom<boolean>;
  readonly rowsAtom: (key: string) => Atom.Atom<Rows>;
  readonly answerAtom: (target: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly beforeItemId: TurnItemId;
  }) => Atom.Atom<AsyncResult.AsyncResult<Rows, E>>;
  readonly leadSinceAtom: (key: string) => Atom.Atom<number | null>;
  /** Only what the user sees of these rows. */
  readonly shownRows: (rows: Rows, leadSince: number | null) => Rows;
}) {
  // What each lead last showed, most recently used last. Only rows the user can see.
  const kept = new Map<string, Rows>();
  const keep = (key: string, rows: Rows) => {
    if (rows.length === 0) return;
    kept.delete(key);
    kept.set(key, rows.slice(-MAX_KEPT_ROWS));
    for (const oldest of kept.keys()) {
      if (kept.size <= MAX_KEPT_LEADS) break;
      kept.delete(oldest);
    }
  };

  const family = Atom.family((key: string) => {
    const { environmentId, threadId } = parseThreadKey(key);
    let last: {
      readonly firstId: string;
      readonly rows: Rows;
      readonly leadSince: number | null;
    } | null = null;
    const keepLast = () => {
      if (last !== null) keep(key, input.shownRows(last.rows, last.leadSince));
    };
    // Without dependencies, so its finalizer runs when the lead closes and not on each update.
    const openAtom = Atom.make((get) => {
      get.addFinalizer(() => {
        keepLast();
        last = null;
      });
    });
    return Atom.make((get): Rows => {
      if (!get(input.hidesWorkAtom(key))) return NO_ROWS;
      get(openAtom);
      const rows = get(input.rowsAtom(key));
      const leadSince = get(input.leadSinceAtom(key));
      const first = rows[0];
      if (first?.visibility !== "local") return NO_ROWS;
      if (last !== null && last.firstId !== first.item.id) keepLast();
      const answer = get(
        input.answerAtom({ environmentId, threadId, beforeItemId: first.item.id }),
      );
      const settled = AsyncResult.isSuccess(answer) && !answer.waiting;
      const held = settled ? undefined : kept.get(key);
      const earlier = (held ?? Option.getOrElse(AsyncResult.value(answer), () => NO_ROWS)).filter(
        ({ item }) => item.ordinal < first.item.ordinal,
      );
      last = { firstId: first.item.id, rows: [...earlier, ...rows], leadSince };
      return earlier;
    }).pipe(
      Atom.withEquality<Rows>(
        (left, right) =>
          left.length === right.length &&
          left.every((row, index) => row.item === right[index]!.item),
      ),
    );
  });
  return { earlierMessagesAtom: family };
}
