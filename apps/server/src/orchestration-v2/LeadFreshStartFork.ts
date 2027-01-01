/**
 * Fork: continues a lead whose context has grown large with a fresh one, in the same thread. Two
 * hidden turns do it: the old session writes a note, T3 Code checks it, and a new session starts
 * from the brief. Everything is derived from stored runs and messages, so a restart anywhere in
 * between continues or repeats a step under the same ids, never twice.
 */
import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { isUserCardId } from "@t3tools/shared/userCards";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import {
  freshPrompt,
  isNoteRun,
  LEAD_NOTE_OUTPUT_SCHEMA,
  mergeNote,
  notePrompt,
} from "./LeadBriefFork.ts";
import {
  FRESH_MESSAGE_PREFIX,
  latestBrief,
  NOTE_MESSAGE_PREFIX,
  userStatements,
} from "./LeadBriefStoreFork.ts";
import { leadFreshStart } from "./LeadThreadTurnFork.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { runOutcome } from "./RestartBackgroundNote.ts";
import { getRecordsWithoutLinks, getThreadWithoutLinks } from "./ThreadWithoutLinksFork.ts";

/** How far back a note counts. After two failed notes the lead goes on for as many turns. */
const RECENT_RUNS = 40;
/** A note older than this many turns is written again instead of used. */
const MAX_RUNS_AFTER_NOTE = 15;
/** A context that is large right after a fresh start would otherwise start fresh for ever. */
const MIN_RUNS_BETWEEN = 3;
/** Models with a small context compact by themselves; below this a fresh start saves little. */
const MIN_LIMIT_OF_MODEL = 100_000;

const LIVE_RUNS = ["queued", "preparing", "starting", "running", "waiting"] as const;
const WAITING_ITEMS = [
  "secret_request",
  "link_request",
  "handoff_request",
  "feedback_request",
  "user_input_request",
] as const;
const includes = (values: ReadonlyArray<string>, value: string) => values.includes(value);

type Step =
  | { readonly type: "wait" }
  | { readonly type: "note"; readonly after: OrchestrationV2Run; readonly attempt: 1 | 2 }
  | { readonly type: "use-note"; readonly note: OrchestrationV2Run };

const WAIT: Step = { type: "wait" };

/** What the last runs of a quiet lead call for, before anything reads the note itself. */
function nextStep(
  runs: ReadonlyArray<OrchestrationV2Run>,
  usage:
    | { readonly usedTokens: number; readonly maxTokens?: number | null | undefined }
    | undefined,
  limit: number,
  /** The brief does not cover every message yet, so the next note follows at once. */
  behind: boolean,
): Step {
  const started = runs
    .filter(
      (run) =>
        run.status !== "rolled_back" && (run.status !== "cancelled" || run.startedAt !== null),
    )
    .toSorted((a, b) => a.ordinal - b.ordinal);
  const latest = started.at(-1);
  if (latest === undefined) return WAIT;
  const boundary = started.findLast((run) => run.freshContext === true)?.ordinal ?? 0;
  const since = started.filter((run) => run.ordinal > boundary);
  const notes = since.filter(isNoteRun);
  const note = notes.at(-1);
  if (note?.status === "completed" && note.output !== undefined) {
    if (since.filter((run) => run.ordinal > note.ordinal).length <= MAX_RUNS_AFTER_NOTE) {
      return { type: "use-note", note };
    }
  } else if (note !== undefined) {
    // Stopped by the user or failed at the provider: asking again at once would only annoy.
    return note.status === "completed" && notes.length === 1 && note.id === latest.id
      ? { type: "note", after: note, attempt: 2 }
      : WAIT;
  }
  if (behind) return { type: "note", after: latest, attempt: 1 };
  if (usage === undefined || (boundary > 0 && since.length < MIN_RUNS_BETWEEN)) return WAIT;
  const ofModel = usage.maxTokens == null ? limit : usage.maxTokens * 0.6;
  if (ofModel < Math.min(limit, MIN_LIMIT_OF_MODEL)) return WAIT;
  return usage.usedTokens >= Math.min(limit, ofModel)
    ? { type: "note", after: latest, attempt: 1 }
    : WAIT;
}

/** @public */
export const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const { never, limitOf, allows } = yield* leadFreshStart;

  /** The lead's recent runs and context size, or null while anything runs, waits or is owed. */
  const quietLead = Effect.fn("LeadFreshStart.quietLead")(function* (threadId: ThreadId) {
    const thread = yield* getThreadWithoutLinks(projections, threadId);
    const now = yield* DateTime.now;
    if (
      !allows(thread) ||
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      thread.handoff?.state === "departing" ||
      thread.handoff?.state === "departed" ||
      (thread.snoozedUntil != null && DateTime.isGreaterThan(thread.snoozedUntil, now)) ||
      thread.activeProviderThreadId === null
    ) {
      return null;
    }
    const active = [thread.activeProviderThreadId];
    const records = yield* getRecordsWithoutLinks(
      projections,
      threadId,
      ["runs", "providerThreads", "providerTurns", "runtimeRequests", "contextTransfers"],
      {
        latestRunLimit: RECENT_RUNS,
        runStatuses: LIVE_RUNS,
        providerThreadIds: active,
        providerTurnThreadIds: active,
        latestProviderTurnUsageOnly: true,
        runtimeRequestStatuses: ["pending"],
        contextTransferStatuses: ["pending"],
      },
    );
    const { runs, providerThreads, providerTurns } = records;
    const latest = runs
      .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
      .reduce<OrchestrationV2Run | undefined>(
        (last, run) => (last === undefined || run.ordinal > last.ordinal ? run : last),
        undefined,
      );
    const providerThread = providerThreads.find(({ id }) => id === thread.activeProviderThreadId);
    if (
      latest === undefined ||
      // A stopped or failed turn is the user's to continue.
      runOutcome(latest) !== "completed" ||
      runs.some((run) => includes(LIVE_RUNS, run.status)) ||
      // A card stays open for long and belongs to no context, so it goes on through a fresh start.
      records.runtimeRequests.some(({ id }) => !isUserCardId(id)) ||
      records.contextTransfers.some(({ targetThreadId }) => targetThreadId === threadId) ||
      providerThread === undefined ||
      providerThread.id !== latest.providerThreadId
    ) {
      return null;
    }
    const { turnItems } = yield* getRecordsWithoutLinks(projections, threadId, ["turnItems"], {
      turnItemTypes: [...WAITING_ITEMS, "command_execution", "dynamic_tool", "subagent"],
      turnItemStatuses: ["pending", "running", "waiting"],
    });
    const nativeWork = derivePendingBackgroundWork({
      latestRun: latest,
      runs,
      providerThreads,
      // Children report by message, so they go on. The session's own commands would end with it.
      turnItems: turnItems.filter(
        (item) => item.type !== "subagent" || item.origin !== "app_owned",
      ),
      activeProviderThreadId: thread.activeProviderThreadId,
    });
    if (
      nativeWork.length > 0 ||
      turnItems.some(
        (item) =>
          includes(WAITING_ITEMS, item.type) &&
          !(item.type === "user_input_request" && isUserCardId(item.requestId)),
      )
    ) {
      return null;
    }
    // Dispatch would queue behind the turn-end capture, whose commit reports the run again.
    if (!latest.checkpointId && (yield* engine.hasUnsettledCheckpointCapture(threadId))) {
      return null;
    }
    const session =
      providerThread.providerSessionId === null
        ? Option.none()
        : yield* providerSessions.get(providerThread.providerSessionId);
    if (Option.isSome(session)) {
      const { hasPendingBackgroundWorkForThread, owesBackgroundWake } = session.value;
      const works = yield* (
        hasPendingBackgroundWorkForThread?.(providerThread, {
          includeSubagents: true,
        }) ?? Effect.succeed(false)
      );
      if (works || (yield* owesBackgroundWake?.(providerThread) ?? Effect.succeed(false))) {
        return null;
      }
    }
    const usage =
      providerTurns.find((turn) => turn.providerThreadId === providerThread.id)?.tokenUsage ??
      providerThread.contextUsage ??
      undefined;
    return { runs, usage, limit: limitOf(thread) };
  });

  const send = (
    threadId: ThreadId,
    id: string,
    text: string,
    kind:
      | { readonly freshContext: true }
      | { readonly outputSchema: typeof LEAD_NOTE_OUTPUT_SCHEMA },
  ) =>
    engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:${id}`),
      messageId: MessageId.make(id),
      threadId,
      text,
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      // Queues when a turn started meanwhile, so it never cuts into one.
      dispatchMode: { type: "start_immediately" },
      ...kind,
    });

  const askForNote = Effect.fn("LeadFreshStart.askForNote")(function* (
    threadId: ThreadId,
    after: OrchestrationV2Run,
    attempt: 1 | 2,
    problem: string | null,
  ) {
    const prompt = notePrompt({
      previous: yield* latestBrief(threadId),
      statements: yield* userStatements(threadId),
      problem,
    });
    yield* send(threadId, `${NOTE_MESSAGE_PREFIX}${attempt}:${after.id}`, prompt, {
      outputSchema: LEAD_NOTE_OUTPUT_SCHEMA,
    });
  });

  const useNote = Effect.fn("LeadFreshStart.useNote")(function* (
    threadId: ThreadId,
    note: OrchestrationV2Run,
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) {
    const submittedAt = DateTime.makeUnsafe(note.output!.submittedAt);
    const statements = yield* userStatements(threadId);
    const merged = mergeNote({
      value: note.output!.value,
      noteRunId: note.id,
      submittedAt,
      statements: statements.filter(({ at }) => DateTime.isLessThanOrEqualTo(at, submittedAt)),
      previous: yield* latestBrief(threadId),
    });
    if ("brief" in merged) {
      const prompt = freshPrompt(merged.brief, statements);
      yield* send(threadId, `${FRESH_MESSAGE_PREFIX}${note.id}`, prompt, { freshContext: true });
      return;
    }
    const boundary = runs.findLast((run) => run.freshContext === true)?.ordinal ?? 0;
    const asked = runs.filter((run) => isNoteRun(run) && run.ordinal > boundary).length;
    yield* Effect.logWarning("a lead's note was not usable", {
      threadId,
      attempt: asked,
      problem: merged.problem,
    });
    if (asked === 1) yield* askForNote(threadId, note, 2, merged.problem);
  });

  const check = Effect.fn("LeadFreshStart.check")(
    function* (threadId: ThreadId) {
      if (never) return;
      const quiet = yield* quietLead(threadId);
      if (quiet === null) return;
      const unread = (yield* latestBrief(threadId))?.unread.length ?? 0;
      const step = nextStep(quiet.runs, quiet.usage, quiet.limit, unread > 0);
      if (step.type === "use-note") yield* useNote(threadId, step.note, quiet.runs);
      if (step.type === "note") {
        const problem =
          step.attempt === 1 ? null : "You ended the turn without submitting the result.";
        yield* askForNote(threadId, step.after, step.attempt, problem);
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("starting a lead fresh was skipped", { threadId, cause }),
        ),
      ),
  );

  const handle = (event: OrchestrationV2DomainEvent) =>
    event.type === "run.updated" && event.payload.status === "completed"
      ? check(event.threadId)
      : Effect.void;

  /** A lead between its note and its fresh start when the server stopped may get no other event. */
  const catchUp = Effect.gen(function* () {
    if (never) return;
    const { threads } = yield* projections.getShellSnapshot({ location: "active" });
    yield* Effect.forEach(threads.filter(allows), ({ id }) => check(id), { discard: true });
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("looking for leads to start fresh failed", { cause }),
    ),
  );

  const start = Effect.fn("LeadFreshStart.start")(function* () {
    if (never) return;
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("lifecycle"), handle).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("lead fresh start stream failed", { cause }),
        ),
      ),
    );
    yield* forkParked(catchUp);
  });

  return { start, handle, catchUp };
});

export const layer = Layer.effectDiscard(Effect.flatMap(make, (service) => service.start())).pipe(
  Layer.provide(ProjectionStore.layer),
);
