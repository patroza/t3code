/**
 * Fork: a question the user put away until later. The snooze is a tag on the thread that asks, so
 * it reaches every device with the thread's row. It only changes what the user is shown: the
 * request stays open, and the agent that asked waits as before.
 */
import type {
  OrchestrationV2PendingRuntimeRequestSummary as Summary,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import { isUserCardId } from "./userCards.ts";

const SNOOZE_TAG_PREFIX = "fork:snoozed:";

interface Tagged {
  readonly tags?: ReadonlyArray<string> | undefined;
}

/** A tag holds 64 characters, so this keeps the UUID every request id ends with. */
const idInTag = (requestId: string): string => requestId.slice(-36);

/**
 * Whole seconds, in base 36 to leave room for the id. `choice` is random and differs each time:
 * setting a tag that is still there does nothing, so going back to an earlier time needs a new one.
 */
export const snoozeTag = (requestId: string, untilMs: number, choice: string): string =>
  `${SNOOZE_TAG_PREFIX}${Math.ceil(untilMs / 1_000).toString(36)}.${choice.slice(0, 4)}:${idInTag(requestId)}`;

export const isSnoozeTag = (tag: string): boolean => tag.startsWith(SNOOZE_TAG_PREFIX);

const parseSnoozeTag = (tag: string): { readonly id: string; readonly until: number } | null => {
  if (!isSnoozeTag(tag)) return null;
  const [seconds = "", ...id] = tag.slice(SNOOZE_TAG_PREFIX.length).split(":");
  const until = Number.parseInt(seconds.split(".")[0]!, 36) * 1_000;
  return Number.isSafeInteger(until) ? { id: id.join(":"), until } : null;
};

/** The times at which snoozes on this thread end, past ones included. */
export const snoozeEnds = ({ tags = [] }: Tagged): ReadonlyArray<number> =>
  tags.flatMap((tag) => parseSnoozeTag(tag)?.until ?? []);

export const snoozeTagsOf = ({ tags = [] }: Tagged, requestId: string): ReadonlyArray<string> =>
  tags.filter((tag) => parseSnoozeTag(tag)?.id === idInTag(requestId));

/** Until when a question was put away, also once that has passed. The last choice counts. */
export const snoozedUntil = (thread: Tagged, requestId: string): number | null => {
  const tag = snoozeTagsOf(thread, requestId).at(-1);
  return tag === undefined ? null : parseSnoozeTag(tag)!.until;
};

/** When a question that was put away came due. Null while it is away, and for one that never was. */
export const dueSince = (thread: Tagged, requestId: string, nowMs: number): number | null => {
  const until = snoozedUntil(thread, requestId);
  return until === null || until > nowMs ? null : until;
};

/** What no longer says anything: of a question that is over, or replaced by a later choice. */
export const staleSnoozeTags = (
  thread: Tagged,
  openRequestIds: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const current = new Set(openRequestIds.map((id) => snoozeTagsOf(thread, id).at(-1)));
  return (thread.tags ?? []).filter((tag) => isSnoozeTag(tag) && !current.has(tag));
};

/** What a row says of these open requests: all of them, and the first by name. */
export const openSummary = (open: NonNullable<Summary["open"]>): Summary | null => {
  const [first] = open;
  return first === undefined
    ? null
    : {
        id: first.id,
        kind: first.kind,
        createdAt: DateTime.makeUnsafe(first.createdAt),
        ...(first.responseCapability.type === "message" ? { blocking: false } : {}),
        ...(isUserCardId(first.id) ? { userOnly: true } : {}),
        open,
      };
};

/**
 * Splits what a thread asks into what is put away and what is not. Null when none of it is, and
 * when the row does not list its questions: then all of it shows, so nothing is lost.
 */
export function splitSnoozed(
  thread: Pick<OrchestrationV2ThreadShell, "pendingRuntimeRequest" | "tags">,
  shows: (untilMs: number, requestId: string) => boolean,
): { readonly awake: Summary | null; readonly snoozed: Summary } | null {
  const request = thread.pendingRuntimeRequest;
  if (request?.open === undefined || !(thread.tags ?? []).some(isSnoozeTag)) return null;
  const isSnoozed = ({ id }: { readonly id: string }) => {
    const until = snoozedUntil(thread, id);
    return until !== null && !shows(until, id);
  };
  const snoozed = openSummary(request.open.filter(isSnoozed));
  if (snoozed === null) return null;
  const open = request.open.filter((one) => !isSnoozed(one));
  // The row's own choice of what to name stands while that is still up.
  return { awake: isSnoozed(request) ? openSummary(open) : { ...request, open }, snoozed };
}

/** A thread's row as the user should hear of it: without what they put away. */
export const withoutSnoozed = (
  thread: OrchestrationV2ThreadShell,
  nowMs: number,
): OrchestrationV2ThreadShell => {
  const split = splitSnoozed(thread, (until) => until <= nowMs);
  return split === null ? thread : { ...thread, pendingRuntimeRequest: split.awake };
};
