/**
 * Fork: what the user writes straight to a thread under a lead, told to that lead with its next
 * turn. Until then it waits as a notice in the lead's history: nothing starts for it, and as it is
 * no message, nothing takes it for the user's words to the lead.
 */
import {
  EventId,
  type MessageId,
  type RunId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { SourceRef } from "@t3tools/contracts/identity";
import {
  type LeadHeard,
  MAX_SAID_TITLE,
  type SaidToThread,
} from "@t3tools/contracts/leadPlaceFork";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderAdapterTurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { isClearComposerCommand } from "@t3tools/shared/composerTrigger";
import { isCatchUpMessage, LEAD_NOTE_MESSAGE_PREFIX } from "@t3tools/shared/leadThreads";
import { isSnoozeTellMessageId } from "@t3tools/shared/questionSnooze";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { isQuestionAnswerMessageId } from "@t3tools/shared/userCards";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { isNativeMaintenanceCommand } from "./CommandPolicy.ts";
import type * as EventSink from "./EventSink.ts";
import { continues } from "./LeadThreadCatchUpFork.ts";
import type { ProjectionRecordFilter, ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import { getRecordsWithoutLinks } from "./ThreadWithoutLinksFork.ts";

type UserItem = Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>;
type Notice = Extract<OrchestrationV2TurnItem, { readonly type: "system_notice" }>;
type Store = Pick<ProjectionStoreV2Shape, "getThreadRecords">;
type Sink = Pick<EventSink.EventSinkV2["Service"], "write">;

const MAX_TEXT = 500;
const MAX_TOLD = 12;

/** Of these nobody can say whether the user wrote it or somebody else. */
const SHARED_CHANNELS = new Set<SourceRef["channel"]>([
  "discord",
  "github",
  "jira",
  "slack",
  "teams",
  "bot",
]);

/**
 * Whether the user typed this to the thread's agent just now. Answers to cards have their own way
 * to the lead, and what T3 Code, a schedule, a guest or an agent sends are not the user's words.
 */
export const isUsersOwnWords = (
  item: UserItem,
  run:
    | Pick<
        OrchestrationV2Run,
        | "userMessageId"
        | "manualContinuationOfRunId"
        | "restartContinuationOfRunId"
        | "usageLimitContinuationOfRunId"
      >
    | undefined,
  source: SourceRef | undefined,
): boolean =>
  // One that waits to join a running turn may still be refused. It comes again once it has joined.
  item.status === "completed" &&
  item.createdBy === "user" &&
  (item.creationSource === "web" ||
    item.creationSource === "mobile" ||
    // VS Code says "server", as T3 Code itself does. The channel is stamped on what a client sends.
    (item.creationSource === "server" && source?.channel === "vscode")) &&
  (source === undefined || !SHARED_CHANNELS.has(source.channel)) &&
  item.scheduledTaskId === undefined &&
  item.senderThreadId === undefined &&
  item.linkedSender === undefined &&
  item.idleCompaction === undefined &&
  item.workflowScript === undefined &&
  item.context?.guest === undefined &&
  !isQuestionAnswerMessageId(item.messageId) &&
  !isSnoozeTellMessageId(item.messageId) &&
  !isCatchUpMessage(item.messageId) &&
  !isNativeMaintenanceCommand(item) &&
  !isClearComposerCommand(item.text) &&
  // A history that was brought here has no run.
  run !== undefined &&
  // Buttons such as "Continue" send a text of T3 Code's own.
  (run.userMessageId !== item.messageId ||
    (run.manualContinuationOfRunId === undefined &&
      run.restartContinuationOfRunId === undefined &&
      run.usageLimitContinuationOfRunId === undefined));

export const saidBy = (
  item: UserItem,
  thread: Pick<SaidToThread, "environmentId" | "threadId" | "title">,
): SaidToThread => {
  const text = assistantCitationsToPlainText(item.text).trim();
  const isShortened = text.length > MAX_TEXT;
  return {
    ...thread,
    title: thread.title.slice(0, MAX_SAID_TITLE).toWellFormed(),
    messageId: item.messageId,
    at: DateTime.formatIso(item.startedAt ?? item.updatedAt),
    text: isShortened ? text.slice(0, MAX_TEXT).toWellFormed() : text,
    isShortened,
    files: item.attachments.length,
  };
};

const filesOf = ({ files }: SaidToThread) =>
  files === 0 ? "" : ` (with ${files} attached ${files === 1 ? "file" : "files"})`;

/** The notice the eye button shows. Its id makes it one, however often it arrives. */
export const heardItem = (leadId: ThreadId, said: SaidToThread, now: DateTime.Utc): Notice => ({
  id: TurnItemId.make(`turn-item:lead-heard:${leadId}:${said.environmentId}:${said.messageId}`),
  threadId: leadId,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  // EventSink allocates the real position.
  ordinal: 0,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
  type: "system_notice",
  level: "info",
  message: `You wrote to “${said.title}”: ${said.text}${said.isShortened ? "…" : ""}${filesOf(said)}`,
  leadHeard: { ...said, told: false },
});

export const heardEvent = (
  payload: Notice,
  occurredAt: DateTime.Utc,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:lead-heard:${payload.leadHeard?.told === true}:${payload.id}`),
  type: "turn-item.updated",
  threadId: payload.threadId,
  // The lead did nothing, so its row keeps its place.
  cleanup: true,
  occurredAt,
  payload,
});

type Heard = Notice & { readonly leadHeard: LeadHeard };

/** It belongs to no turn, but stands in the history where it came in. */
export const isLeadNote = (item: OrchestrationV2TurnItem): item is Heard =>
  item.type === "system_notice" && item.leadHeard !== undefined;

/** The part of a lead's history that `untold` looks at. */
export const NOTICES = {
  turnItemTypes: ["system_notice"],
  turnItemStatuses: ["completed"],
} as const satisfies ProjectionRecordFilter;

/** What the lead's agent has not read yet, oldest first. */
const untold = (turnItems: ReadonlyArray<OrchestrationV2TurnItem>) =>
  turnItems
    .filter(isLeadNote)
    .filter(({ leadHeard }) => !leadHeard.told)
    .toSorted((left, right) => Date.parse(left.leadHeard.at) - Date.parse(right.leadHeard.at));

/** In the note's own form, as it can come from another machine. */
const timeOf = (at: string) =>
  Option.match(DateTime.make(at), { onNone: () => "Unknown time", onSome: DateTime.formatIso });
const titleOf = (title: string) =>
  title.slice(0, MAX_SAID_TITLE).replaceAll("<", "‹").replaceAll(">", "›");

/** The one note for all of it. */
export const heardNote = (heard: ReadonlyArray<SaidToThread>): string => {
  const shown = heard.slice(-MAX_TOLD);
  const more = heard.length - shown.length;
  const lines = shown.map((said) => {
    // Quoted, so that nothing in it reads as a part of this note.
    const text = JSON.stringify(said.text).replaceAll("</", "<\\/");
    const rest = said.isShortened ? " (only the start; `t3_thread_read` has all of it)" : "";
    return `- ${timeOf(said.at)}, to ${formatThreadLink(said, titleOf(said.title))}: ${text}${rest}${filesOf(said)}`;
  });
  return `<user_wrote_to_threads>
Since your last turn the user wrote this straight to threads under you, and reads the replies there. It is not addressed to you: no message to you, no answer to a card of yours, no approval of anything you asked, and not their words for your brief. Take it into account, but don't answer it or pass it on.
${lines.join("\n")}${more === 0 ? "" : `\n${more} earlier ones are left out.`}
</user_wrote_to_threads>`;
};

const NOTHING: { readonly note: string | null; readonly received: Effect.Effect<void> } = {
  note: null,
  received: Effect.void,
};

const MAX_CONTINUED = 10;

/** Also of a turn that carries a guest's on, such as after a restart: its message is T3 Code's. */
const isGuestsTurn = Effect.fn("LeadHeard.isGuestsTurn")(function* (
  store: Store,
  threadId: ThreadId,
  first: { readonly runId: RunId; readonly messageId: MessageId },
) {
  let { runId, messageId } = first;
  for (let step = 0; step < MAX_CONTINUED; step++) {
    const { messages, runs } = yield* getRecordsWithoutLinks(
      store,
      threadId,
      ["messages", "runs"],
      { messageIds: [messageId], runIds: [runId] },
    );
    if (messages.some(({ id, context }) => id === messageId && context?.guest !== undefined))
      return true;
    const run = runs.find(({ id }) => id === runId);
    const before = run === undefined ? undefined : continues(run);
    if (before === undefined) return false;
    const { runs: earlier } = yield* getRecordsWithoutLinks(store, threadId, ["runs"], {
      runIds: [before],
    });
    const previous = earlier.find(({ id }) => id === before);
    if (previous === undefined) return true;
    runId = previous.id;
    messageId = previous.userMessageId;
  }
  // Nobody knows whose it is, and the note can wait for the next turn.
  return true;
});

/** The note for the turn that starts now, and what to record once the provider has it. */
export const readHeard = Effect.fn("LeadHeard.read")(
  function* (
    store: Store,
    sink: Sink,
    {
      threadId,
      runId,
      message,
      inlineContextLength,
    }: Pick<ProviderAdapterTurnInput, "threadId" | "runId" | "message" | "inlineContextLength">,
  ) {
    // The turn that writes the brief must not take it for the user's words, and a command gets no
    // context at all.
    if (
      message.messageId.startsWith(LEAD_NOTE_MESSAGE_PREFIX) ||
      message.text.slice(inlineContextLength ?? 0).startsWith("/")
    )
      return NOTHING;
    const { turnItems } = yield* getRecordsWithoutLinks(store, threadId, ["turnItems"], NOTICES);
    const heard = untold(turnItems);
    if (heard.length === 0) return NOTHING;
    // A guest would read the answer. It waits for the next turn that is not theirs.
    if (yield* isGuestsTurn(store, threadId, { runId, messageId: message.messageId }))
      return NOTHING;
    const received = Effect.gen(function* () {
      const now = yield* DateTime.now;
      yield* sink.write({
        events: heard.map((item) =>
          heardEvent({ ...item, leadHeard: { ...item.leadHeard, told: true } }, now),
        ),
      });
    }).pipe(
      // Unrecorded, the lead reads it once more.
      Effect.catchCause((cause) =>
        Effect.logWarning("recording what a lead heard failed", { threadId, cause }),
      ),
    );
    return { note: heardNote(heard.map(({ leadHeard }) => leadHeard)), received };
  },
  (effect, _store, _sink, { threadId }) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Effect.as(
          Effect.logWarning("reading what a lead heard failed", { threadId, cause }),
          NOTHING,
        ),
      ),
    ),
);
