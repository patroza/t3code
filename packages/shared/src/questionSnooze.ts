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
 * `told` adds `.t`, which older apps ignore while still reading the time and request id.
 */
export const snoozeTag = (
  requestId: string,
  untilMs: number,
  choice: string,
  told = false,
): string =>
  `${SNOOZE_TAG_PREFIX}${Math.ceil(untilMs / 1_000).toString(36)}.${choice.slice(0, told ? 3 : 4)}${told ? ".t" : ""}:${idInTag(requestId)}`;

export const isSnoozeTag = (tag: string): boolean => tag.startsWith(SNOOZE_TAG_PREFIX);

/** The same snooze for the id its question has after a move. */
export const retagSnooze = (tag: string, requestId: string): string =>
  `${tag.slice(0, tag.indexOf(":", SNOOZE_TAG_PREFIX.length))}:${idInTag(requestId)}`;

const parseSnoozeTag = (
  tag: string,
): { readonly id: string; readonly until: number; readonly told: boolean } | null => {
  if (!isSnoozeTag(tag)) return null;
  const [seconds = "", ...id] = tag.slice(SNOOZE_TAG_PREFIX.length).split(":");
  const [untilPart = "", , toldPart] = seconds.split(".");
  const until = Number.parseInt(untilPart, 36) * 1_000;
  return Number.isSafeInteger(until) ? { id: id.join(":"), until, told: toldPart === "t" } : null;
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

/** Whether the thread was told that the user postponed this question. */
export const snoozedTold = (thread: Tagged, requestId: string): boolean => {
  const tag = snoozeTagsOf(thread, requestId).at(-1);
  return tag !== undefined && parseSnoozeTag(tag)!.told;
};

/**
 * Whether a pending request can be snoozed while telling the thread to continue without the user.
 * Only non-blocking questions (`responseCapability.type === "message"`, e.g. `ask_user`) qualify;
 * approvals, waits, and blocking tool calls stay snooze-only.
 */
export function canTellSnoozedRequest(request: {
  readonly kind: string;
  readonly responseCapability: { readonly type: string };
}): boolean {
  return request.kind === "user_input" && request.responseCapability.type === "message";
}

/** Stored as the user's, so that it is delivered like their message, but not their words. */
export const SNOOZE_TELL_MESSAGE_PREFIX = "snooze-tell:";

export const snoozeTellMessageId = (requestId: string): string =>
  `${SNOOZE_TELL_MESSAGE_PREFIX}${requestId}`;

export const isSnoozeTellMessageId = (messageId: string | undefined): boolean =>
  messageId !== undefined && messageId.startsWith(SNOOZE_TELL_MESSAGE_PREFIX);

const INDEFINITE_SNOOZE_MIN_MS = Date.UTC(9999, 0, 1);
const INDEFINITE_SNOOZE_PHRASE = "later (no set time)";

const formatSnoozeTimeUtc = (untilMs: number): string => {
  if (untilMs >= INDEFINITE_SNOOZE_MIN_MS) return INDEFINITE_SNOOZE_PHRASE;
  const iso = DateTime.formatIso(DateTime.makeUnsafe(untilMs));
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
};

const SNOOZE_TELL_UNTIL_RE =
  /^\[T3 Code: The user postponed this question until (later \(no set time\)|(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC)\./;

/** Parses the snooze target time from a stored snooze-tell notice so clients can format it locally. */
export function parseSnoozeTellUntil(
  text: string,
): { readonly kind: "indefinite" } | { readonly kind: "until"; readonly untilIso: string } | null {
  const match = SNOOZE_TELL_UNTIL_RE.exec(text);
  if (match === null) return null;
  if (match[1] === INDEFINITE_SNOOZE_PHRASE) return { kind: "indefinite" };
  return { kind: "until", untilIso: `${match[2]!}T${match[3]!}:00.000Z` };
}

/** The notice sent to a thread when the user snoozes a question and tells the thread to carry on. */
export function formatSnoozeTellMessage(input: {
  readonly untilMs: number;
  readonly questionPreview?: string | undefined;
}): string {
  const untilText = formatSnoozeTimeUtc(input.untilMs);
  const core =
    `[T3 Code: The user postponed this question until ${untilText}. ` +
    "This is NOT an answer: neither yes, nor no, nor a choice of the recommended option. " +
    "Continue with everything that does not depend on this answer. " +
    "Do NOT do anything that needed this answer, especially anything hard to undo. " +
    "Do not ask this same question again. " +
    "The user's real answer will arrive later as a message.]";
  const preview = input.questionPreview?.trim();
  if (!preview) return core;
  const bounded = preview.length <= 200 ? preview : `${preview.slice(0, 197)}...`;
  return `${core}\n\nPostponed question: ${bounded}`;
}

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
