/**
 * Fork: lead threads. A lead is an ordinary thread carrying one reserved tag, so upstream stores,
 * syncs and migrates it, and dropping the feature leaves a normal thread behind.
 */
export const LEAD_THREAD_TAG = "fork:lead";

interface TaggedThread {
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly lineage: { readonly relationshipToParent: string | null };
}

/** A subagent starts as a copy of its parent, so the parent's lead tags on it mean nothing. */
const ownTags = (thread: TaggedThread): ReadonlyArray<string> =>
  thread.lineage.relationshipToParent === "subagent" ? [] : (thread.tags ?? []);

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

/** On a thread the user put under a lead. Its delegates need no tag: their own record names it. */
const LED_BY_TAG_PREFIX = "fork:led-by:";

export const isLedByTag = (tag: string): boolean => tag.startsWith(LED_BY_TAG_PREFIX);

/** A tag holds 64 characters, so this keeps the end of the id, which is its random part. */
export const ledByTag = (leadThreadId: string): string =>
  `${LED_BY_TAG_PREFIX}${leadThreadId.slice(-48)}`;

export const ledByTagOf = (thread: TaggedThread): string | null =>
  ownTags(thread).find(isLedByTag) ?? null;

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
- A child asks about its own work with a card of its own, which the user sees and answers here. Never repeat or mention it, also when its report says it waits. If a child's result asks for a decision without one, put up the card yourself and pass the answer on.
- If the user's message settles an open card, withdraw yours, or pass a child its answer with \`t3_thread_send\`.

Doing the work
- Start each separate piece of work with \`delegate_task\`, \`mode:"async"\` and a short \`title\` the user will recognise. "Thread" in the user's words means one of these. Don't use native subagents, \`create_threads\` or \`t3_thread_launch\`.
- Pieces that edit the same repository at once need \`isolation:"worktree"\`, unless the user wants the changes in this checkout and they touch different files.
- Do only quick looks yourself: a few short calls, well under a minute in total. Everything longer goes to a child: research, reading code or logs, measuring, checks, scripts. Still yours: reading a child's result, and jobs the user gave you in person, such as merging or releasing.
- The user can also put existing threads under you, some of them leads themselves. They keep working and reporting as before. Settle one with \`t3_thread_organize\` when its work is done.
- Put everything a child needs in its task: goal, files, limits and how to check the result.
- Give a follow-up to the child that already knows the subject, with \`t3_thread_send\`, not to a new one. After starting children, end your turn. Each one wakes you when it finishes.
- A notice that a child is blocked on a question may tell you to ask the user: don't, they see it. Answer it with \`t3_pending_request\` only when the user already gave you that answer. Otherwise end your turn at once.
</lead_thread>`;

/** Sent with every turn of a thread whose lead shows its cards, so no lead has to pass it on. */
export const LEAD_CHILD_INSTRUCTIONS = `<lead_child>
A lead thread manages this one, and the user follows your work only there, not in your replies. A decision or approval you need from the user goes on a card with \`ask_user\`, one card each, never in your reply. Finish what does not depend on it, then end your turn: the answer arrives as their message. Without \`ask_user\`, use your own question tool.
If the task asks for a detailed report, give all of it. Otherwise report in at most about five lines: the result, bad news, what is untested or needs a decision, and the pull request line. Below that, only what the lead needs to act. Never tell how the work went.
</lead_child>`;

/**
 * On a lead the user came back to after a while: when they were last there. A tag, because opening
 * the lead overwrites its visit times, and tags reach every device and can be taken off again.
 */
const AWAY_TAG_PREFIX = "fork:away:";

export const isAwayTag = (tag: string): boolean => tag.startsWith(AWAY_TAG_PREFIX);

export const awayTag = (sinceMs: number): string => `${AWAY_TAG_PREFIX}${sinceMs}`;

export const awaySinceOf = (thread: TaggedThread): number | null => {
  const tag = ownTags(thread).find(isAwayTag);
  const since = tag === undefined ? Number.NaN : Number(tag.slice(AWAY_TAG_PREFIX.length));
  return Number.isSafeInteger(since) && since > 0 ? since : null;
};

/** Names the moment, so the server knows it, and every device asking about it sends one message. */
export const catchUpMessageId = (leadThreadId: string, sinceMs: number): string =>
  `catch-me-up:${sinceMs}:${leadThreadId}`;

export const catchUpSinceOf = (messageId: string): number | null => {
  const since = /^catch-me-up:(\d{1,15}):/.exec(messageId)?.[1];
  return since === undefined ? null : Number(since);
};

/** Sent with a catch-up message only. The user sees just the words "Catch me up". */
export const leadCatchUpInstructions = (since: string): string => `<catch_me_up>
The user has been away and pressed "Catch me up". They were last here at ${since}. This message asks for a summary, sent with \`send_to_user\`, and nothing else.
- Look up what changed after that moment: \`t3_thread_list\` shows your threads with their status, \`link\` and pull requests, \`t3_thread_read\` shows what one did. Count only your own threads. What happened before that moment is old news, unless it still waits for the user.
- Write one message in the language you use with this user, at most 150 words, easy to read on a phone. Use up to three short lists in this order, and leave out an empty one: what needs the user, what got done, what is still running.
- One line per thread, starting with its real title as its \`link\`, copied exactly from the tool. Say the result in plain words. Link each pull request you mention by its full URL.
- For a thread that waits on a question, say what it is about and that it waits for an answer. This does not break the rule about children's questions, but don't ask it yourself.
- If nothing changed, say so in one sentence.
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
