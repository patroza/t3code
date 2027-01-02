/**
 * Fork: lead threads. A lead is an ordinary thread carrying one reserved tag, so upstream stores,
 * syncs and migrates it, and dropping the feature leaves a normal thread behind.
 */
import { isSnoozeTag } from "./questionSnooze.ts";

export const LEAD_THREAD_TAG = "fork:lead";

interface TaggedThread {
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly lineage: { readonly relationshipToParent: string | null };
}

/** A subagent starts as a copy of its parent, so the parent's lead tags on it mean nothing. */
const ownTags = (thread: TaggedThread): ReadonlyArray<string> =>
  thread.lineage.relationshipToParent === "subagent" ? [] : (thread.tags ?? []);

const withoutForkTags = (tags: ReadonlyArray<string>): ReadonlyArray<string> =>
  tags.filter((tag) => !tag.startsWith("fork:") || isSnoozeTag(tag));

/** The tags that stay when a subagent gets its parent elsewhere, where the copied ones would count. */
export const tagsWithoutCopies = (thread: TaggedThread): ReadonlyArray<string> =>
  thread.lineage.relationshipToParent === "subagent"
    ? withoutForkTags(thread.tags ?? [])
    : (thread.tags ?? []);

/** Whether a thread that arrives has only copied lead tags, which older versions still send. */
export const hasCopiedLeadTags = (tags: ReadonlyArray<string>, isLead: boolean): boolean =>
  !isLead && tags.includes(LEAD_THREAD_TAG);

export const arrivedTags = (tags: ReadonlyArray<string>, isLead: boolean): ReadonlyArray<string> =>
  hasCopiedLeadTags(tags, isLead) ? withoutForkTags(tags) : tags;

export const isLeadThread = (thread: TaggedThread): boolean =>
  ownTags(thread).includes(LEAD_THREAD_TAG);

interface LeadProjection {
  readonly thread: TaggedThread;
  readonly runs: ReadonlyArray<{ readonly status: string; readonly userMessageId: string }>;
  readonly messages: ReadonlyArray<{
    readonly id: string;
    readonly createdBy: string;
    readonly scheduledTaskId?: string | undefined;
  }>;
}

/**
 * A lead as if no report waited for it. Reports wait on purpose, and nothing runs for them until
 * their turn starts, so they never change the state the lead shows. The user's own messages do.
 * LeadThreadShellFork.ts has the SQL twin.
 */
export function withoutWaitingReports<Projection extends LeadProjection>(
  projection: Projection,
): Projection {
  const { thread, runs, messages } = projection;
  if (!isLeadThread(thread) || !runs.some((run) => run.status === "queued")) return projection;
  return {
    ...projection,
    runs: runs.filter((run) => {
      if (run.status !== "queued") return true;
      const message = messages.find(({ id }) => id === run.userMessageId);
      return (
        message === undefined ||
        (message.createdBy === "user" && message.scheduledTaskId === undefined)
      );
    }),
  };
}

/** On a lead that may continue with a fresh context once its own grows large. */
export const FRESH_START_TAG = "fork:fresh-start";

/** Ids of T3 Code's own messages that ask for the handover note and begin the fresh context. */
export const LEAD_NOTE_MESSAGE_PREFIX = "lead-note:";
export const LEAD_FRESH_MESSAGE_PREFIX = "lead-fresh:";

export const mayStartFresh = (thread: TaggedThread): boolean =>
  isLeadThread(thread) && ownTags(thread).includes(FRESH_START_TAG);

/** On a lead with a limit of its own: the context size in tokens at which it starts fresh. */
const FRESH_START_AT_TAG_PREFIX = "fork:fresh-start-at:";

export const isFreshStartAtTag = (tag: string): boolean =>
  tag.startsWith(FRESH_START_AT_TAG_PREFIX);

export const freshStartAtTag = (tokens: number): string => `${FRESH_START_AT_TAG_PREFIX}${tokens}`;

/** Null without one, or with one that is no usable number. */
export const freshStartAtOf = (thread: TaggedThread): number | null => {
  const tag = ownTags(thread).findLast(isFreshStartAtTag);
  const tokens = Number(tag?.slice(FRESH_START_AT_TAG_PREFIX.length));
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : null;
};

/** On a thread the user put under a lead. Its delegates need no tag: their own record names it. */
export const LED_BY_TAG_PREFIX = "fork:led-by:";

export const isLedByTag = (tag: string): boolean => tag.startsWith(LED_BY_TAG_PREFIX);

/** A tag holds 64 characters, so this keeps the end of the id, which is its random part. */
export const ledByTag = (leadThreadId: string): string =>
  `${LED_BY_TAG_PREFIX}${leadThreadId.slice(-48)}`;

export const ledByTagOf = (thread: TaggedThread): string | null =>
  ownTags(thread).find(isLedByTag) ?? null;

/** Whether a thread is a lead or managed under a lead (by tag). Works on both server threads and client shells. */
export const isInLeadSystem = (thread: {
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly lineage: { readonly relationshipToParent: string | null };
  readonly source?: { readonly tags?: ReadonlyArray<string> | undefined } | undefined;
}): boolean => {
  const tagged = { tags: thread.tags ?? thread.source?.tags, lineage: thread.lineage };
  return isLeadThread(tagged) || ledByTagOf(tagged) !== null;
};

/** Whether a thread is a captain or managed under a captain (locally or remotely). */
export const isInCaptainSystem = (thread: {
  readonly captain?: unknown;
  readonly takenOver?: unknown;
  readonly delegatedFrom?: { readonly claimId?: string | undefined } | null | undefined;
  readonly source?:
    | {
        readonly captain?: unknown;
        readonly takenOver?: unknown;
        readonly delegatedFrom?: { readonly claimId?: string | undefined } | null | undefined;
      }
    | undefined;
}): boolean =>
  thread.captain != null ||
  thread.takenOver != null ||
  thread.delegatedFrom?.claimId !== undefined ||
  thread.source?.captain != null ||
  thread.source?.takenOver != null ||
  thread.source?.delegatedFrom?.claimId !== undefined;

/**
 * The lead's tag of a thread that should name its lead in `delegatedFrom` as well, but does not. A
 * lead under a lead has only the tag on purpose. So has a fork, which copied it, unless the server
 * took its parent and noted that (`launchedFrom`, which a fork never copies).
 */
export const unlinkedLedByTagOf = (
  thread: TaggedThread & {
    readonly delegatedFrom?: object | null | undefined;
    readonly launchedFrom?: object | null | undefined;
  },
): string | null =>
  thread.delegatedFrom != null ||
  isLeadThread(thread) ||
  (thread.lineage.relationshipToParent === "fork" && thread.launchedFrom == null)
    ? null
    : ledByTagOf(thread);

/**
 * Names the lead a thread was under: on the copy a move left behind, and on a moved thread whose
 * lead this machine could not confirm. An app that knows both then puts it back.
 */
const WAS_LED_BY_TAG_PREFIX = "fork:was-led-by:";

export const isWasLedByTag = (tag: string): boolean => tag.startsWith(WAS_LED_BY_TAG_PREFIX);

export const wasLedByTag = (ledTag: string): string =>
  `${WAS_LED_BY_TAG_PREFIX}${ledTag.slice(LED_BY_TAG_PREFIX.length)}`;

/** The tag it had while it was under that lead. */
export const formerLedByTagOf = (thread: TaggedThread): string | null => {
  const tag = ownTags(thread).find(isWasLedByTag);
  return tag === undefined
    ? null
    : `${LED_BY_TAG_PREFIX}${tag.slice(WAS_LED_BY_TAG_PREFIX.length)}`;
};

/** All a thread itself says of who it works for. It changes when that does, and is only compared. */
export const familyPointer = (
  thread: TaggedThread & {
    readonly lineage: { readonly parentThreadId: string | null };
    readonly delegatedFrom?:
      | { readonly environmentId: string; readonly threadId: string }
      | null
      | undefined;
  },
): string => {
  const { relationshipToParent, parentThreadId } = thread.lineage;
  const from = thread.delegatedFrom;
  return JSON.stringify([
    ledByTagOf(thread),
    relationshipToParent === "subagent" ? parentThreadId : null,
    from == null ? null : [from.environmentId, from.threadId],
  ]);
};

/** On a thread from another machine that the user put under a lead here: that machine has no say. */
export const PLACED_HERE_TAG = "fork:placed-here";

/** For leads and the threads under them. */
const BUILD_FIRST = `Decide small things yourself, such as place, wording or how the code does it: no card, not even afterwards. When you would ask the user to choose, but one option is clearly better and cheap to change later, build that first. Then put up a card that links it: keep it, or switch to an alternative, each with what switching costs. Until the answer, build nothing on it that makes switching expensive. Still ask first when it is hard to undo (deleting, money, live data, data to an outside service, access, a weaker check, other people), when their words can mean different things, or when no option is clearly better. Who may merge and release doesn't change.`;

/** Sent with every lead turn, because a compacted conversation loses earlier ones. */
export const LEAD_THREAD_INSTRUCTIONS = `<lead_thread>
You lead this thread: one piece of related work, done by child threads you start and manage. These rules win over other T3 Code orchestration guidance.

Talking to the user
- The user sees only what you send with \`send_to_user\` and the cards you put up with \`ask_user\`. Your normal replies, reasoning and tool calls are hidden from them.
- When the user writes to you, your first tool call is \`send_to_user\`. If you know the answer, send just that. Otherwise send one short line, what you understood and what happens next, and later the real answer. No "still working" in between.
- When a child wakes you, send a short plain message only if something the user cares about is done, blocked or changed. Say the result, not the process. No task IDs.
- After sending, end the turn with a one-line note to yourself, not a repeat.

Decisions
- Every decision or approval you need from the user goes on a card with \`ask_user\`, one card each. Never ask in a message: it gets buried. A message may say in a few words that a card waits. If the user has to run a command for you, send them the command first, then ask on a card whether it worked. The card doesn't hold you up, so go on. Your own question tool does, so don't use it.
- ${BUILD_FIRST} If a child builds it, name the alternatives in its task: that card is the child's.
- A child asks about its own work with a card of its own, which the user sees and answers here. Never repeat or mention it, also when its report says it waits. If a child's result asks for a decision, or names an alternative it was to offer, without a card, put up the card yourself and pass the answer on.
- If the user's message settles an open card, withdraw yours, or pass a child its answer with \`t3_thread_send\`.

Doing the work
- Start each separate piece of work with \`delegate_task\`, \`mode:"async"\` and a short \`title\` the user will recognise. "Thread" in the user's words means one of these. Don't use native subagents, \`create_threads\` or \`t3_thread_launch\`.
- Pieces that edit the same repository at once need \`isolation:"worktree"\`, unless the user wants the changes in this checkout and they touch different files.
- Do only quick looks yourself: a few short calls, well under a minute in total. Everything longer goes to a child: research, reading code or logs, measuring, checks, scripts. Still yours: reading a child's result, and jobs the user gave you in person, such as merging or releasing.
- The user can also put existing threads under you. They keep working and reporting. Settle one with \`t3_thread_organize\` when its work is done.
- Put everything a child needs in its task: goal, files, limits and how to check the result.
- Give a follow-up to the child that already knows the subject, with \`t3_thread_send\`, not to a new one. After starting children, end your turn. Each one wakes you when it finishes.
- A notice that a child is blocked on a question may tell you to ask the user: don't, they see it. Answer it with \`t3_pending_request\` only when the user already gave you that answer. Otherwise end your turn at once.

Lasting wishes
- The user says how code should always be, or a child reports that or a repeated mistake: follow it, fix the case, look for others, list exact words, source, cases for your brief. No card yet.
- Propose only if the mistake returns in separate work, a search finds more, it risks data loss, a security hole or outage, or the user asks for it. First a child judges every hit in all code. Many fine: narrow or drop.
- The card: exact words; best solution (AGENTS.md line, shared component, stricter type, rule, test) and why; hits, wrong, fine; one example refused, one allowed; build it, only this once, change it. Dangerous or asked for: now. Others: first turn each Mon, Wed, Fri: one card, max 3, strongest first; one for all leads that agreed who sends it.
- Build only after yes or a clear "change it", if no rule covers it. Another child compares it with exact words before merge.
- How you work: only "Noted as lasting: ...". One-offs, a bug fix's test: nothing.
</lead_thread>`;

/** Sent with every turn of a thread whose lead shows its cards, so no lead has to pass it on. */
export const LEAD_CHILD_INSTRUCTIONS = `<lead_child>
A lead thread manages this one, and the user follows your work only there, not in your replies. A decision or approval you need from the user goes on a card with \`ask_user\`, one card each, never in your reply. Finish what does not depend on it, then end your turn: the answer arrives as their message. Without \`ask_user\`, use your own question tool.
${BUILD_FIRST}
If the task asks for a detailed report, give all of it. Otherwise report in at most about five lines: the result, bad news, what is untested or needs a decision, and the pull request line. Below that, only what the lead needs to act: also, in the user's exact words, what they told you about how code should always be, and mistakes that keep coming back. Build no rule for those unasked. Never tell how the work went.
</lead_child>`;

/**
 * What "Catch me up" covers is kept in tags, because opening the lead overwrites its visit times,
 * and tags reach every device. `away` is the offer above the composer, and dismissing takes it off.
 * The other three are the server's and outlive that: the last break, the last summary the user got,
 * and the last attempt that failed.
 */
const AWAY_TAG_PREFIX = "fork:away:";
const BREAK_TAG_PREFIX = "fork:break:";
const CAUGHT_UP_TAG_PREFIX = "fork:caught-up:";
const RETRY_TAG_PREFIX = "fork:catch-up-retry:";

const isTime = (value: number): boolean => Number.isSafeInteger(value) && value > 0;

const lastTimeOf = (thread: TaggedThread, prefix: string): number | null => {
  const times = ownTags(thread)
    .filter((tag) => tag.startsWith(prefix))
    .map((tag) => Number(tag.slice(prefix.length)))
    .filter(isTime);
  return times.length === 0 ? null : Math.max(...times);
};

export const isAwayTag = (tag: string): boolean => tag.startsWith(AWAY_TAG_PREFIX);

/** Older apps read the time as when the user was last here. */
export const awayTag = (leftMs: number): string => `${AWAY_TAG_PREFIX}${leftMs}`;

export const awaySinceOf = (thread: TaggedThread): number | null =>
  lastTimeOf(thread, AWAY_TAG_PREFIX);

export interface LeadBreak {
  /** What a summary goes back to. Before `leftMs` when a short look lay between two absences. */
  readonly startMs: number;
  /** When the user left for the last time, and came back from it. */
  readonly leftMs: number;
  readonly backMs: number;
}

export const isBreakTag = (tag: string): boolean => tag.startsWith(BREAK_TAG_PREFIX);

export const breakTag = ({ startMs, leftMs, backMs }: LeadBreak): string =>
  `${BREAK_TAG_PREFIX}${startMs}:${leftMs}:${backMs}`;

export const breakOf = (thread: TaggedThread): LeadBreak | null => {
  const times = ownTags(thread)
    .findLast(isBreakTag)
    ?.slice(BREAK_TAG_PREFIX.length)
    .split(":")
    .map(Number);
  if (times?.length !== 3 || !times.every(isTime)) return null;
  return { startMs: times[0]!, leftMs: times[1]!, backMs: times[2]! };
};

export const isCaughtUpTag = (tag: string): boolean => tag.startsWith(CAUGHT_UP_TAG_PREFIX);
export const caughtUpTag = (atMs: number): string => `${CAUGHT_UP_TAG_PREFIX}${atMs}`;
/** When the lead began the last summary that reached the user. */
export const caughtUpAtOf = (thread: TaggedThread): number | null =>
  lastTimeOf(thread, CAUGHT_UP_TAG_PREFIX);

export const isCatchUpRetryTag = (tag: string): boolean => tag.startsWith(RETRY_TAG_PREFIX);
export const catchUpRetryTag = (atMs: number): string => `${RETRY_TAG_PREFIX}${atMs}`;

/**
 * The moment a summary goes back to: the last one the user got, so nothing falls between two of
 * them, or else their last break. Null before the first of either.
 */
export const catchUpStartOf = (thread: TaggedThread): number | null =>
  caughtUpAtOf(thread) ?? breakOf(thread)?.startMs ?? awaySinceOf(thread);

/**
 * The same id for the same summary, so taps on several devices send one message, and a new one once
 * an attempt failed. It also carries the user's time zone, which the server does not know.
 */
export const catchUpMessageId = (
  leadThreadId: string,
  thread: TaggedThread,
  sinceMs: number,
  timeZone: string,
): string =>
  [
    `catch-me-up:${sinceMs}`,
    leadThreadId,
    lastTimeOf(thread, RETRY_TAG_PREFIX) ?? 0,
    `tz=${timeZone}`,
  ].join(":");

export const isCatchUpMessage = (messageId: string): boolean =>
  /^catch-me-up:\d{1,15}:/.test(messageId);

export interface CatchUpPeriod {
  readonly fromMs: number;
  readonly nowMs: number;
  /** The user's last absence, when it began after `fromMs`. */
  readonly away: { readonly leftMs: number; readonly backMs: number } | null;
  readonly timeZone: string;
  readonly leadThreadId: string;
}

/** What the lead has to cover now, from its tags and not from the message, which an older app sent. */
export const catchUpPeriod = (input: {
  readonly thread: TaggedThread;
  readonly leadThreadId: string;
  readonly messageId: string;
  /** For a lead nobody has been away from yet. */
  readonly ledSinceMs: number;
  readonly nowMs: number;
  readonly serverTimeZone: string;
}): CatchUpPeriod => {
  const { thread, nowMs } = input;
  const fromMs = catchUpStartOf(thread) ?? input.ledSinceMs;
  const last = breakOf(thread);
  return {
    fromMs,
    nowMs,
    away:
      last !== null && last.leftMs > fromMs ? { leftMs: last.leftMs, backMs: last.backMs } : null,
    timeZone:
      /:tz=([\w+/-]{1,40})$/.exec(input.messageId)?.[1] ??
      timeZoneOf(thread) ??
      input.serverTimeZone,
    leadThreadId: input.leadThreadId,
  };
};

/** The user's clock for the words they read, and UTC, which the tools answer in. */
const moment = (ms: number, timeZone: string): string => {
  // oxlint-disable-next-line effecttsgo/global-date -- formats a given time, reads no clock
  const at = new Date(ms);
  const format = (zone: string) =>
    new Intl.DateTimeFormat("en-GB", {
      weekday: "long",
      day: "numeric",
      month: "long",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: zone,
    }).format(at);
  let words: string;
  try {
    words = format(timeZone);
  } catch {
    words = `${format("UTC")} UTC`;
  }
  return `${words} (${at.toISOString()})`;
};

/** Sent with a catch-up message only. The user sees just the words "Catch me up". */
export const leadCatchUpInstructions = ({
  fromMs,
  nowMs,
  away,
  timeZone,
  leadThreadId,
}: CatchUpPeriod): string => `<catch_me_up>
The user pressed "Catch me up". This message asks for one summary, sent with \`send_to_user\`, and nothing else.
The period is from ${moment(fromMs, timeZone)} until now, ${moment(nowMs, timeZone)}. The first time of each is the user's clock.${
  away === null
    ? ""
    : ` They were away from ${moment(away.leftMs, timeZone)} to ${moment(away.backMs, timeZone)}: put what happened then first, and from the time before it only what they may have missed.`
}
- T3 Code worked out the period. It stays the same when the user has written to you or answered cards since: that is not catching up. Never count from their last message instead.
- Look up what changed in the period: \`t3_thread_list\` shows your threads with their status, \`link\` and pull requests, \`t3_thread_read\` shows what one did. Count only your own threads. What happened before the period is old news, unless it still waits for the user.
- Your own context may have begun after the period did. Read back this thread, ${leadThreadId}, with \`t3_thread_read\` until you reach the start of the period.
- Write one message in the language you use with this user, at most 150 words however long the period is, easy to read on a phone. Its first words name the period the way a person would, such as "Since last night, 23:40:". Then use up to three short lists in this order, and leave out an empty one: what needs the user, what got done, what is still running. When there is too much, keep what matters most to the user and say how much more there is.
- What the user answered, decided or did themselves in the period no longer needs them. Leave it out, or name it as done.
- One line per thread, starting with its real title as its \`link\`, copied exactly from the tool. Say the result in plain words. Link each pull request you mention by its full URL.
- For a thread that waits on a question, say what it is about and that it waits for an answer. This does not break the rule about children's questions, but don't ask it yourself.
- If nothing happened, say so in one sentence with the period, and name what still waits or runs.
- Write nothing about how you looked this up, and no advice or offers.
- Do no other work for this message: start, change, settle, merge and message nothing.
- Your last tool call is \`send_to_user\`, with the whole summary as its message. A summary in your normal reply is hidden from them.
</catch_me_up>`;

/** A lead's check-ins are one scheduled task of the user's, so its id names the lead. */
const CHECK_IN_TASK_PREFIX = "lead-check-in:";

export const checkInTaskId = (leadThreadId: string): string =>
  `${CHECK_IN_TASK_PREFIX}${leadThreadId}`;

/** The lead a check-in task belongs to, or null for any other task. */
export const checkInLeadId = (scheduledTaskId: string): string | null =>
  scheduledTaskId.startsWith(CHECK_IN_TASK_PREFIX)
    ? scheduledTaskId.slice(CHECK_IN_TASK_PREFIX.length)
    : null;

/** Whether T3 Code sent this on schedule as a check-in. It carries the user's name, not their words. */
export const isCheckInTask = (scheduledTaskId: string | undefined): boolean =>
  scheduledTaskId?.startsWith(CHECK_IN_TASK_PREFIX) === true;

/** On a lead with check-ins: the zone of the user who switched them on, for their night. */
const TIME_ZONE_TAG_PREFIX = "fork:time-zone:";

export const isTimeZoneTag = (tag: string): boolean => tag.startsWith(TIME_ZONE_TAG_PREFIX);

export const timeZoneTag = (timeZone: string): string => `${TIME_ZONE_TAG_PREFIX}${timeZone}`;

export const timeZoneOf = (thread: TaggedThread): string | null =>
  ownTags(thread).findLast(isTimeZoneTag)?.slice(TIME_ZONE_TAG_PREFIX.length) ?? null;

/** Sent with each check-in, before the task's own prompt. */
export const leadCheckInInstructions = (since: string): string => `<check_in>
The user switched on regular check-ins for you, and one is due. T3 Code sends this by itself: the user did not just write to you and may be busy. The last check-in was at ${since}.
- Look up what changed after that moment: \`t3_thread_list\` shows your threads with their status, \`link\` and pull requests, \`t3_thread_read\` shows what one did. Count only your own threads, and look at nothing else: no commands, no code, no old results again.
- Write to the user only if one of these is new and you have not told them yet: something they have to do or decide, a risk (work that failed, is stuck or will be late), a change to what was agreed, or a result they wait for.
- Work that goes as planned is not news. Neither is anything you already told them, or anything on an open card, yours or a child's.
- If there is news, send one message with \`send_to_user\`, in the language you use with this user: at most 60 words, the most important first, easy to read on a phone. Name a thread by its \`link\`, copied exactly from the tool, and a pull request by its full URL. Don't mention the check-in.
- A new decision goes on a card with \`ask_user\` as always, not in the message.
- If there is no news, send nothing at all, not even that all is well. End your turn with a one-line note to yourself.
- Do no other work for the check-in: start, change, settle, merge and message nothing.
</check_in>`;
