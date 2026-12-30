import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  ComposerContextId,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { expect, it } from "@effect/vitest";
import {
  checkInTaskId,
  isLeadThread,
  LEAD_THREAD_TAG,
  ledByTag,
} from "@t3tools/shared/leadThreads";
import { filterLeadTurnItems } from "@t3tools/shared/leadView";
import { movedRequestId } from "@t3tools/shared/movedThread";
import {
  isSnoozeTellMessageId,
  snoozedUntil,
  snoozeTag,
  snoozeTellMessageId,
} from "@t3tools/shared/questionSnooze";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import { hasUnknownAuthors } from "../../mcp/importAuthorsFork.ts";
import { importedMessageEvents } from "../../orchestration-v2/importedHistory.ts";
import {
  mergeNote,
  notePrompt,
  renderBrief,
  type LeadNote,
  type StoredBrief,
} from "../../orchestration-v2/LeadBriefFork.ts";
import {
  FRESH_MESSAGE_PREFIX,
  latestBrief,
  userStatements,
} from "../../orchestration-v2/LeadBriefStoreFork.ts";
import { listDueTasks } from "../../scheduledTasks/ScheduledTaskService.ts";
import { DELETED_THREAD_CONTENT_TABLES } from "../../orchestration-v2/ProjectionMaintenance.ts";
import { partsOf } from "./ThreadDepartureFork.ts";
import {
  box,
  boxProject,
  descriptorWithoutWholeImport,
  laptop,
  laptopProject,
  layerTestHost,
  makeServers,
  modelSelection,
  send,
  type Side,
  startPush,
  startWatches,
  until,
} from "./WholeThreadMoveFork.testkit.ts";

const threadId = ThreadId.make("thread:lead");
const requestId = RuntimeRequestId.make("ask-user:00000000-0000-4000-8000-000000000001");
const SNOOZED_UNTIL = Date.UTC(2100, 0, 1);

const notThere = { instanceId: ProviderInstanceId.make("not-there"), model: "other" };

/** Every 25th message is the user's; the rest are agents' reports and replies. */
const HISTORY = 2_600;
const typed = (index: number) => index % 25 === 0;

/** An open question of the lead that waits for no turn. */
const cardEvents = (
  id: RuntimeRequestId,
  question: string,
  ordinal: number,
  now: DateTime.Utc,
): ReadonlyArray<OrchestrationV2DomainEvent> => {
  const nodeId = NodeId.make(`node:${id}`);
  const place = { threadId, runId: null, providerThreadId: null, providerTurnId: null };
  return [
    {
      id: EventId.make(`seed:node:${id}`),
      type: "node.updated",
      threadId,
      nodeId,
      occurredAt: now,
      payload: {
        ...place,
        id: nodeId,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "user_input_request",
        status: "waiting",
        countsForRun: false,
        nativeItemRef: null,
        runtimeRequestId: id,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    },
    {
      id: EventId.make(`seed:card:${id}`),
      type: "turn-item.updated",
      threadId,
      nodeId,
      occurredAt: now,
      payload: {
        ...place,
        id: TurnItemId.make(`turn-item:${id}`),
        nodeId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "waiting",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "user_input_request",
        requestId: id,
        questions: [
          {
            id: "color",
            header: "Color",
            question,
            options: [
              { label: "Blue", description: "Blue" },
              { label: "Red", description: "Red" },
            ],
          },
        ],
        responseMode: "message",
      },
    },
    {
      id: EventId.make(`seed:request:${id}`),
      type: "runtime-request.updated",
      threadId,
      nodeId,
      occurredAt: now,
      payload: {
        id,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: null,
      },
    },
  ];
};

/** A lead with a history longer than an ordinary move carries, and an open, snoozed question. */
const seedLead = Effect.fn("seedLead")(function* (
  a: Side,
  repo: string,
  messages = HISTORY,
  { lead = true, snoozedUntil: until = SNOOZED_UNTIL } = {},
) {
  yield* a.orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make("command:create"),
    threadId,
    projectId: laptopProject,
    title: "Release",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: repo,
  });
  const at = (index: number) =>
    DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2026, 9, 1) + index * 1_000));
  const history = Array.from({ length: messages }, (_, index) =>
    importedMessageEvents({
      prefix: "seed",
      threadId,
      index,
      message: {
        role: index % 2 === 0 || typed(index) ? "user" : "assistant",
        text: typed(index) ? `Wish ${index} zanzibar` : `Report ${index} quixotic`,
        createdAt: at(index),
        ...(index % 2 === 0 && !typed(index)
          ? { sender: { createdBy: "agent" as const, creationSource: "mcp" as const } }
          : {}),
      },
    }),
  );
  for (let start = 0; start < history.length; start += 500) {
    yield* a.sink.write({ events: history.slice(start, start + 500).flat() });
  }
  const now = yield* DateTime.now;
  const notice = MessageId.make(snoozeTellMessageId(requestId));
  const place = { threadId, runId: null, providerThreadId: null, providerTurnId: null };
  const { thread } = yield* a.projections.getThreadRecords(threadId, []);
  const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
    ...importedMessageEvents({
      prefix: "seed",
      threadId,
      index: messages,
      message: { role: "user", text: "T3 NOTICE: postponed", createdAt: at(messages) },
    }).map((event): OrchestrationV2DomainEvent =>
      event.type === "message.updated"
        ? { ...event, payload: { ...event.payload, id: notice } }
        : event.type === "turn-item.updated" && event.payload.type === "user_message"
          ? { ...event, payload: { ...event.payload, messageId: notice } }
          : event,
    ),
    // The lead's words to the user, between their first and second wish.
    {
      id: EventId.make("seed:said"),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        ...place,
        id: TurnItemId.make("turn-item:said"),
        nodeId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: messages + 3,
        status: "completed",
        title: null,
        startedAt: DateTime.makeUnsafe(at(10)),
        completedAt: DateTime.makeUnsafe(at(10)),
        updatedAt: now,
        type: "dynamic_tool",
        toolName: "mcp__t3-code__send_to_user",
        input: {},
        output: { sentMessage: "LEAD SAYS: on it" },
      },
    },
    ...cardEvents(requestId, "Which color?", messages + 2, now),
    {
      id: EventId.make("seed:tags"),
      type: "thread.tags-updated",
      threadId,
      occurredAt: now,
      payload: {
        ...thread,
        tags: [
          ...(lead ? [LEAD_THREAD_TAG] : []),
          "release",
          ledByTag("thread:stays"),
          snoozeTag(requestId, until, "abcd"),
        ],
        leadSince: lead ? DateTime.makeUnsafe(Date.UTC(2026, 9, 1)) : null,
      },
    },
  ];
  yield* a.sink.write({ events });
});

/** Messages that wait while nothing runs, as reports to a lead do. */
const seedQueue = Effect.fn("seedQueue")(function* (
  a: Side,
  waiting: ReadonlyArray<{
    readonly id: string;
    readonly text: string;
    readonly context?: OrchestrationMessageContext;
    readonly model?: ModelSelection;
  }>,
) {
  const now = yield* DateTime.now;
  yield* a.sink.write({
    events: waiting.flatMap(
      (
        { id, text, context, model = modelSelection },
        index,
      ): ReadonlyArray<OrchestrationV2DomainEvent> => {
        const runId = RunId.make(`run:waiting:${index}`);
        const messageId = MessageId.make(id);
        return [
          {
            id: EventId.make(`seed:waiting-message:${index}`),
            type: "message.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: messageId,
              threadId,
              runId,
              nodeId: null,
              role: "user",
              text,
              attachments: [],
              ...(context === undefined ? {} : { context }),
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make(`seed:waiting-run:${index}`),
            type: "run.created",
            threadId,
            runId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: runId,
              threadId,
              ordinal: index + 1,
              providerInstanceId: modelSelection.instanceId,
              modelSelection: model,
              providerThreadId: null,
              userMessageId: messageId,
              rootNodeId: null,
              activeAttemptId: null,
              status: "queued",
              queuePosition: index + 1,
              requestedAt: now,
              startedAt: null,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ];
      },
    ),
  });
});

const messagesOf = (side: Side, id: ThreadId) =>
  Effect.map(side.projections.getThreadRecords(id, ["messages"]), ({ messages }) => messages);

/** Whether this copy takes a message of the user. */
const takesMessage = (side: Side, id: ThreadId) =>
  send(side, id, `probe:${id}`, "Are you there?").pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

const departedTo = (a: Side) =>
  until(a, threadId, ({ thread }) => thread.handoff?.state === "departed").pipe(
    Effect.map(({ thread }) => {
      if (thread.handoff?.state !== "departed") throw new Error("not departed");
      return thread.handoff.threadId;
    }),
  );

const statementsOf = (side: Side, id: ThreadId) =>
  userStatements(id).pipe(Effect.provideService(SqlClient.SqlClient, side.sql));

const move = { threadId, environmentId: box.environmentId, projectId: boxProject };

it.live("a lead arrives as a lead, over a connection and a server that fail on the way", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const servers = yield* makeServers();
      const { a, b } = servers;
      yield* servers.link();
      yield* seedLead(a, servers.laptopRepo);
      const checkIn = checkInTaskId(threadId);
      yield* a.tasks.upsert({
        id: ScheduledTaskId.make(checkIn),
        title: "Check-in",
        prompt: "How is it going?",
        enabled: true,
        schedule: { type: "interval", everyMs: 3_600_000 },
        projectId: laptopProject,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
      });
      const before = yield* statementsOf(a, threadId);
      expect((yield* a.handoff.options(threadId)).leaves).toEqual({
        olderMessages: 576,
        ignoredFiles: true,
        attachments: false,
      });

      // The second part arrives and its answer is lost; the third is lost on its way.
      yield* Ref.set(servers.fates, ["arrives", "arrives", "reply lost", "lost", "arrives"]);
      const departed = yield* a.handoff.start(move);
      if (departed.state !== "departed") throw new Error(departed.state);
      const there = departed.threadId;

      const arrived = yield* b.orchestrator.getThreadProjection(there);
      expect(isLeadThread(arrived.thread)).toBe(true);
      expect(arrived.thread.tags).toContain("release");
      // Its own lead stays behind, so the tag that named it does too.
      expect(arrived.thread.tags?.some((tag) => tag.startsWith("fork:led-by:"))).toBe(false);
      expect(arrived.thread.leadSince).toEqual(DateTime.makeUnsafe(Date.UTC(2026, 9, 1)));
      const texts = arrived.messages.filter(({ role }) => role !== "system");
      expect(new Set(texts.map(({ text }) => text)).size).toBe(texts.length);
      // All the user typed, and the notice is not theirs.
      const theirs = texts.filter(({ createdBy, role }) => createdBy === "user" && role === "user");
      expect(theirs).toHaveLength(HISTORY / 25);
      expect(theirs.every(({ text }) => text.startsWith("Wish "))).toBe(true);
      // Its id is the only mark by which everything else tells it from the user's words.
      const notice = texts.find(({ text }) => text.startsWith("T3 NOTICE"));
      expect(notice?.createdBy).toBe("agent");
      expect(isSnoozeTellMessageId(notice?.id)).toBe(true);
      // What the user sees of the conversation: their wishes, and the lead's words where they were.
      const visible = filterLeadTurnItems(arrived.visibleTurnItems, {
        isWorking: false,
        leadSince: arrived.thread.leadSince?.epochMilliseconds ?? null,
      }).flatMap(({ item }) =>
        item.type === "user_message"
          ? [item.text]
          : item.type === "dynamic_tool"
            ? [sentMessageFromToolItem(item)]
            : [],
      );
      expect(visible.slice(0, 3)).toEqual([
        "Wish 0 zanzibar",
        "LEAD SAYS: on it",
        "Wish 25 zanzibar",
      ]);
      expect(visible).toHaveLength(HISTORY / 25 + 1);
      // The brief's numbers still mean the same words.
      const after = yield* statementsOf(b, there);
      const own = before.filter(({ text }) => !text.startsWith("T3 NOTICE"));
      expect(after.filter(({ text }) => text.startsWith("Wish"))).toMatchObject(
        own.map(({ number, text }) => ({ number, text })),
      );
      // A quiet lead costs no turn.
      expect(yield* Ref.get(b.turns)).toHaveLength(0);

      const card = movedRequestId(there, requestId);
      expect(arrived.runtimeRequests).toMatchObject([{ id: card, status: "pending" }]);
      expect(snoozedUntil(arrived.thread, card)).toBe(SNOOZED_UNTIL);
      expect((yield* b.tasks.list()).tasks).toMatchObject([
        { id: checkInTaskId(there), threadId: there, enabled: true, createdBy: "user" },
      ]);

      // The old card takes no answer; the moved one takes the user's, and only once.
      const answer = (side: Side, id: ThreadId, request: string, n: number) =>
        side.orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(`command:answer:${n}`),
          threadId: id,
          requestId: RuntimeRequestId.make(request),
          answers: { color: "Blue" },
          createdBy: "user",
          creationSource: "web",
        });
      yield* answer(a, threadId, requestId, 1).pipe(Effect.flip);
      yield* answer(b, there, card, 2);
      const answered = yield* until(
        b,
        there,
        ({ runs }) => runs.length === 1 && runs[0]?.status === "completed",
      );
      const given = answered.messages.filter(
        ({ role, text }) => role === "user" && text.includes("Blue"),
      );
      expect(given.map(({ createdBy }) => createdBy)).toEqual(["user"]);
      yield* answer(b, there, card, 3).pipe(Effect.flip);
      const [turn] = yield* Ref.get(b.turns);
      expect(turn?.text).toContain("Blue");
      expect(turn?.text).not.toContain('"statements"');
      // What the user says next is counted on from the moved ones.
      const next = (yield* statementsOf(b, there)).at(-1);
      expect(next?.number).toBe(Math.max(...after.map(({ number }) => number)) + 1);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a history cut off halfway stays hidden, goes on after a restart, and takes a part twice",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const servers = yield* makeServers();
        const { b } = servers;
        const source = {
          environmentId: laptop.environmentId,
          threadId,
          handoffId: "handoff-1",
        };
        const messages = Array.from({ length: 250 }, (_, index) => ({
          role: "user" as const,
          text: `Wish ${index} zanzibar`,
          createdAt: "2026-10-01T00:00:00.000Z",
        }));
        const post = (part: Parameters<typeof b.arrival.part>[0]["part"]) =>
          b.arrival.part({ source, part });
        const [first, second, third] = partsOf(messages, 0);
        const begin = { type: "begin", digest: "one", total: messages.length } as const;
        expect(yield* post(begin)).toEqual({ stored: 0, landed: false });
        const sent = { type: "messages", digest: "one" } as const;
        yield* post({ ...sent, ...first! });
        // The same part twice, one after the other and at the same time.
        expect(yield* post({ ...sent, ...first! })).toEqual({ stored: 100, landed: false });
        yield* Effect.all([post({ ...sent, ...second! }), post({ ...sent, ...second! })], {
          concurrency: 2,
        });

        // Halfway: stored, and nowhere to be seen.
        const rows = b.sql<{ readonly n: number }>`
          SELECT COUNT(*) AS n FROM orchestration_v2_projection_messages`;
        expect(yield* rows).toEqual([{ n: 200 }]);
        const seen = Effect.gen(function* () {
          const { threads } = yield* b.projections.getShellSnapshot({ location: "active" });
          const found = yield* b.search.search({ query: "zanzibar" });
          const hits = yield* b.search.searchThreads({ query: "zanzibar" });
          return threads.length + found.matches.length + hits.matches.length;
        });
        expect(yield* seen).toBe(0);
        // The next part cannot come before the one it follows, and no state before the end.
        yield* post({ ...sent, from: 220, messages: third!.messages.slice(20) }).pipe(Effect.flip);

        yield* servers.restartBox;
        expect(yield* post(begin)).toEqual({ stored: 200, landed: false });
        yield* post({ ...sent, ...third! });
        expect(yield* rows).toEqual([{ n: 250 }]);
        expect(yield* seen).toBe(0);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move goes on from where it was when the sending server restarts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const servers = yield* makeServers();
      const { a, b } = servers;
      yield* servers.link();
      yield* seedLead(a, servers.laptopRepo, 600);
      yield* Ref.set(servers.fates, ["arrives", "arrives", "arrives", "never answered"]);
      yield* a.handoff.start(move).pipe(Effect.forkScoped);
      yield* Deferred.await(servers.waiting);
      const sent = (yield* Ref.get(servers.parts)).length;
      expect((yield* a.projections.getThreadRecords(threadId, [])).thread.handoff?.state).toBe(
        "departing",
      );

      yield* servers.restartLaptop;
      const { thread } = yield* until(
        a,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
      const resumed = (yield* Ref.get(servers.parts)).slice(sent);
      expect(resumed[0]?.type).toBe("begin");
      expect(resumed.find((part) => part.type === "messages")).toMatchObject({ from: 200 });
      if (thread.handoff?.state !== "departed") throw new Error("not departed");
      const arrived = yield* b.orchestrator.getThreadProjection(thread.handoff.threadId);
      expect(arrived.messages.filter(({ role }) => role !== "system")).toHaveLength(601);
      const all = yield* b.sql`SELECT 1 FROM orchestration_v2_projection_threads`;
      expect(all).toHaveLength(1);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

// A move is: begin, two parts of messages, the state, the import. Each may stop both machines,
// before it arrived or before its answer did.
it.live.each(
  [0, 1, 2, 3, 4].flatMap((step) =>
    (["never answered", "arrives unanswered"] as const).map((fate) => ({ step, fate })),
  ),
)(
  "one copy goes on, with the whole history, after a stop at step $step ($fate)",
  ({ step, fate }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const servers = yield* makeServers();
        const { a, b } = servers;
        yield* servers.link();
        yield* seedLead(a, servers.laptopRepo, 150);
        yield* seedQueue(a, [{ id: "message:waiting", text: "WAITING WISH" }]);
        yield* Ref.set(servers.fates, [
          ...Array.from({ length: step }, () => "arrives" as const),
          fate,
        ]);
        yield* a.handoff.start(move).pipe(Effect.forkScoped);
        yield* Deferred.await(servers.waiting);
        expect(yield* takesMessage(a, threadId)).toBe(false);

        yield* servers.restartBox;
        yield* servers.restartLaptop;
        const there = yield* departedTo(a);
        const arrived = yield* until(b, there, ({ runs }) => runs.at(-1)?.status === "completed");
        const texts = arrived.messages.filter(({ text }) => text !== "box replied.");
        // 150 of the history, T3's notice, and the one that waited.
        expect(texts).toHaveLength(152);
        expect(texts.filter(({ text }) => text === "WAITING WISH")).toHaveLength(1);
        expect(isLeadThread(arrived.thread)).toBe(true);
        expect(yield* b.sql`SELECT 1 FROM orchestration_v2_projection_threads`).toHaveLength(1);
        expect(yield* takesMessage(a, threadId)).toBe(false);
        expect(yield* takesMessage(b, there)).toBe(true);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread that is there has arrived, even while finishing it fails", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const servers = yield* makeServers();
      const { a, b } = servers;
      yield* servers.link();
      yield* seedLead(a, servers.laptopRepo, 60);
      yield* seedQueue(a, [{ id: "message:waiting", text: "WAITING WISH", model: notThere }]);
      yield* b.sql`
        CREATE TRIGGER stuck BEFORE DELETE ON t3_fork_thread_arrivals
        BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
      const departed = yield* a.handoff.start(move);
      if (departed.state !== "departed") throw new Error(departed.state);
      const there = departed.threadId;
      expect(yield* takesMessage(a, threadId)).toBe(false);

      // It cannot start here, so it waits for the user, who picks another model and sends it.
      const held = yield* b.projections.getThreadRecords(there, ["runs"]);
      expect(held.runs).toMatchObject([
        { status: "queued", queueHeld: true, modelSelection: notThere },
      ]);
      const runId = held.runs[0]!.id;
      yield* b.orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("command:edit"),
        threadId: there,
        runId,
        text: "WAITING WISH, changed",
        modelSelection,
      });
      yield* b.orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make("command:start"),
        threadId: there,
        runId,
      });
      yield* until(b, there, ({ runs }) => runs.at(-1)?.status === "completed");
      expect((yield* Ref.get(b.turns)).at(-1)?.text).toContain("WAITING WISH, changed");

      // The next start of the server finishes it, and nothing goes twice.
      yield* b.sql`DROP TRIGGER stuck`;
      yield* servers.restartBox;
      yield* b.arrival.sweep;
      expect(yield* b.sql`SELECT 1 FROM t3_fork_thread_arrivals`).toEqual([]);
      const messages = yield* messagesOf(b, there);
      expect(messages.filter(({ text }) => text.startsWith("WAITING WISH"))).toHaveLength(1);
      expect(yield* takesMessage(b, there)).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "an import without what was sent ahead of it is refused, and the thread works on here",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const servers = yield* makeServers();
        const { a, b } = servers;
        yield* servers.link();
        yield* seedLead(a, servers.laptopRepo, 60);
        const wiped =
          b.sql`UPDATE t3_fork_thread_arrivals SET updated_at = '2026-01-01T00:00:00.000Z'`.pipe(
            Effect.andThen(b.arrival.sweep),
            Effect.orDie,
          );
        yield* Ref.set(servers.fates, ["arrives", "arrives", "arrives", wiped]);
        const failure = yield* a.handoff.start(move).pipe(Effect.flip);
        expect(failure.message).toContain("Move it again.");
        expect(yield* b.sql`SELECT 1 FROM orchestration_v2_projection_threads`).toEqual([]);
        expect(yield* takesMessage(a, threadId)).toBe(true);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("nothing takes away what arrived while the thread is being written", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const servers = yield* makeServers();
      const { a, b } = servers;
      yield* servers.link();
      yield* seedLead(a, servers.laptopRepo, 60);
      yield* Ref.set(
        servers.onLanding,
        Effect.gen(function* () {
          const { thread } = yield* a.projections.getThreadRecords(threadId, []);
          const source = {
            environmentId: laptop.environmentId,
            threadId,
            handoffId: thread.handoff!.handoffId,
          };
          yield* b.arrival.part({ source, part: { type: "begin", digest: "other", total: 5 } });
          yield* b.arrival.part({ source, part: { type: "discard" } });
          yield* b.sql`UPDATE t3_fork_thread_arrivals SET updated_at = '2026-01-01T00:00:00.000Z'`;
          yield* b.arrival.sweep;
        }).pipe(Effect.orDie),
      );
      const departed = yield* a.handoff.start(move);
      if (departed.state !== "departed") throw new Error(departed.state);
      expect(yield* messagesOf(b, departed.threadId)).toHaveLength(61);
      expect(yield* statementsOf(b, departed.threadId)).toHaveLength(3);
      expect(yield* b.sql`SELECT 1 FROM t3_fork_thread_arrivals`).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("what waits cannot change on the way, and a task that comes due runs after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const servers = yield* makeServers();
      const { a, b } = servers;
      yield* servers.link();
      yield* seedLead(a, servers.laptopRepo, 60);
      const context: OrchestrationMessageContext = {
        version: 1,
        records: [
          {
            version: 1,
            kind: "terminal",
            contextId: ComposerContextId.make("terminal-1"),
            label: "Terminal",
            terminalId: "terminal",
            terminalLabel: "Terminal",
            lineStart: 1,
            lineEnd: 1,
            text: "EXCERPT of a terminal",
          },
        ],
      };
      const model = { ...modelSelection, model: "gpt-5.4-mini" };
      yield* seedQueue(a, [
        { id: "message:waiting", text: "WAITING WISH", context, model },
        { id: "message:second", text: "SECOND WISH" },
      ]);
      const now = yield* DateTime.now;
      const due = yield* a.tasks.upsert({
        title: "Once",
        prompt: "Look once.",
        enabled: true,
        schedule: { type: "once", runAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })) },
        projectId: laptopProject,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
      });
      yield* Ref.set(servers.fates, ["arrives", "arrives", "never answered"]);
      yield* a.handoff.start(move).pipe(Effect.forkScoped);
      yield* Deferred.await(servers.waiting);

      const queue = { commandId: CommandId.make("command:queue"), threadId };
      const runId = RunId.make("run:waiting:0");
      const moving = "This thread is moving to Box";
      for (const command of [
        { ...queue, type: "queued-run.cancel", runId },
        { ...queue, type: "queued-run.edit", runId, text: "Changed" },
        { ...queue, type: "queued-run.reorder", runId, beforeRunId: null },
        { ...queue, type: "queue.resume" },
      ] as const) {
        const refusal = yield* a.orchestrator
          .dispatch({ ...command, commandId: CommandId.make(`command:${command.type}`) } as never)
          .pipe(Effect.flip);
        expect(refusal).toMatchObject({ cause: expect.stringContaining(moving) });
      }
      // It comes due now. Here it waits for the thread.
      const past = DateTime.formatIso(DateTime.subtract(now, { minutes: 1 }));
      yield* a.sql`
        UPDATE scheduled_tasks SET next_run_at = ${past},
          schedule_json = json_set(schedule_json, '$.runAt', ${past})
        WHERE task_id = ${due.task.id}`;
      const dueHere = listDueTasks(now).pipe(Effect.provideService(SqlClient.SqlClient, a.sql));
      expect(yield* dueHere).toEqual([]);

      yield* servers.restartLaptop;
      const there = yield* departedTo(a);
      const [task, ...others] = (yield* b.tasks.list()).tasks;
      expect(others).toEqual([]);
      expect(task).toMatchObject({ enabled: true, lastRunAt: null, title: "Once" });
      expect(Date.parse(task!.nextRunAt!)).toBeGreaterThan(DateTime.toEpochMillis(now));

      const ran = yield* until(
        b,
        there,
        ({ runs }) => runs.length === 2 && runs.every(({ status }) => status === "completed"),
      );
      expect(ran.runs[0]?.modelSelection.model).toBe("gpt-5.4-mini");
      expect(ran.runs[1]?.modelSelection.model).toBe(modelSelection.model);
      const first = ran.messages.find(({ text }) => text === "WAITING WISH");
      expect(first?.context?.records).toMatchObject([{ text: "EXCERPT of a terminal" }]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

const effort = { id: "effort", value: "high" };
const agentMode = { id: "agent-mode", value: "bypass" };
const acpMode = { id: "_t3/session-mode", value: "bypass" };
const picked = [effort, agentMode, acpMode];

const seedPicks = Effect.fn("seedPicks")(function* (a: Side) {
  yield* seedQueue(a, [
    { id: "message:sent", text: "SENT", model: { ...modelSelection, options: picked } },
    { id: "message:held", text: "HELD", model: { ...notThere, options: picked } },
  ]);
  yield* a.tasks.upsert({
    title: "Nightly",
    prompt: "Look again.",
    enabled: true,
    schedule: { type: "interval", everyMs: 3_600_000 },
    projectId: laptopProject,
    threadId,
    workspaceStrategy: { type: "root" },
    modelSelection: { ...modelSelection, options: picked },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
  });
});

it.live.each([
  { access: "auto", kept: [effort], keptUnknown: [] },
  { access: "full-access", kept: picked, keptUnknown: picked },
] as const)(
  "what moves over a link with $access brings no wider agent mode",
  ({ access, kept, keptUnknown }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const servers = yield* makeServers();
        const { a, b } = servers;
        yield* servers.link(access);
        yield* seedLead(a, servers.laptopRepo, 60);
        yield* seedPicks(a);
        const departed = yield* a.handoff.start(move);
        if (departed.state !== "departed") throw new Error(departed.state);
        const { runs } = yield* until(
          b,
          departed.threadId,
          (projection) => projection.runs[0]?.status === "completed",
        );
        expect(runs[0]?.modelSelection.options).toEqual(kept);
        expect(runs[1]).toMatchObject({ status: "queued", queueHeld: true });
        expect(runs[1]?.modelSelection.options).toEqual(keptUnknown);
        const [task] = (yield* b.tasks.list()).tasks;
        expect(task?.modelSelection.options).toEqual(kept);
        expect(task).toMatchObject({ enabled: access === "full-access", runtimeMode: access });
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("what is finished late keeps to what the link allowed when the thread arrived", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const servers = yield* makeServers();
      const { a, b } = servers;
      yield* servers.link("auto");
      yield* seedLead(a, servers.laptopRepo, 60);
      yield* seedPicks(a);
      yield* b.sql`
        CREATE TRIGGER stuck BEFORE DELETE ON t3_fork_thread_arrivals
        BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
      yield* b.sql`
        CREATE TRIGGER stuck_runs BEFORE INSERT ON orchestration_v2_projection_runs
        BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
      const departed = yield* a.handoff.start(move);
      if (departed.state !== "departed") throw new Error(departed.state);
      const there = departed.threadId;
      const [arrived] = (yield* b.tasks.list()).tasks;
      yield* b.tasks.delete({ id: arrived!.id });
      // The user takes the thread over and lets it do everything, before the rest is in.
      yield* b.orchestrator.dispatch({
        type: "thread.link-origin.adopt",
        commandId: CommandId.make("command:adopt"),
        threadId: there,
      } as never);
      yield* b.orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("command:mode"),
        threadId: there,
        runtimeMode: "full-access",
      });
      yield* b.sql`DROP TRIGGER stuck_runs`;
      yield* b.sql`DROP TRIGGER stuck`;
      yield* servers.restartBox;
      yield* b.arrival.sweep;

      const { runs } = yield* b.projections.getThreadRecords(there, ["runs"]);
      expect(runs.map(({ queueHeld }) => queueHeld)).toEqual([true, true]);
      expect(runs.map(({ modelSelection: { options } }) => options)).toEqual([[effort], []]);
      expect((yield* b.tasks.list()).tasks).toMatchObject([
        { enabled: false, runtimeMode: "auto", modelSelection: { options: [effort] } },
      ]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a state sent again counts once, and a full machine says so", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { b } = yield* makeServers();
      const source = { environmentId: laptop.environmentId, threadId, handoffId: "again" };
      const post = (part: Parameters<typeof b.arrival.part>[0]["part"]) =>
        b.arrival.part({ source, part });
      const state = {
        tags: ["x".repeat(60)],
        autoSettleDisabledAt: null,
        lastVisitedAt: null,
        leadSince: null,
        pullRequests: [],
        issues: [],
        cards: [],
        queue: [],
        scheduledTasks: [],
      };
      yield* post({ type: "begin", digest: "one", total: 0 });
      const counted = b.sql<{ readonly bytes: number }>`SELECT bytes FROM t3_fork_thread_arrivals`;
      yield* post({ type: "state", digest: "one", state });
      const once = yield* counted;
      expect(once[0]?.bytes).toBeGreaterThan(60);
      yield* post({ type: "state", digest: "one", state });
      expect(yield* counted).toEqual(once);

      yield* b.sql`
        INSERT INTO t3_fork_thread_arrivals (thread_id, digest, total, bytes, updated_at)
        VALUES ('thread:other', 'x', 0, ${512 * 1024 * 1024}, '2026-12-30T00:00:00.000Z')`;
      const more = { ...state, tags: [...state.tags, "more"] };
      const refusal = yield* post({ type: "state", digest: "one", state: more }).pipe(Effect.flip);
      expect(refusal.message).toContain("no room for this thread right now");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a hold on what waits does not keep a move from being confirmed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const servers = yield* makeServers();
      const { a } = servers;
      yield* servers.link();
      yield* seedLead(a, servers.laptopRepo, 60);
      yield* seedQueue(a, [{ id: "message:waiting", text: "WAITING WISH" }]);
      yield* Ref.set(servers.fates, ["arrives", "arrives", "arrives", "arrives unanswered"]);
      yield* a.handoff.start(move).pipe(Effect.forkScoped);
      yield* Deferred.await(servers.waiting);
      const { runs } = yield* a.projections.getThreadRecords(threadId, ["runs"]);
      const [run] = runs;
      yield* a.sink.write({
        events: [
          {
            id: EventId.make("seed:hold"),
            type: "run.updated",
            threadId,
            runId: run!.id,
            providerInstanceId: run!.providerInstanceId,
            occurredAt: yield* DateTime.now,
            payload: { ...run!, queueHeld: true },
          },
        ],
      });
      yield* servers.restartLaptop;
      yield* departedTo(a);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a move that is given up leaves nothing on the other machine and frees the thread here",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const servers = yield* makeServers();
        const { a, b } = servers;
        yield* servers.link();
        yield* seedLead(a, servers.laptopRepo, 600);
        const leftovers = Effect.gen(function* () {
          const counts = yield* Effect.forEach(
            [...DELETED_THREAD_CONTENT_TABLES, "t3_fork_thread_arrivals", "t3_fork_moved_leads"],
            (table) => b.sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM ${b.sql(table)}`,
          );
          const events = yield* b.sql<{ readonly n: number }>`
            SELECT COUNT(*) AS n FROM orchestration_events WHERE aggregate_kind = 'thread'`;
          return [...counts.flat(), ...events].reduce((sum, { n }) => sum + n, 0);
        });

        // Three parts arrive, then the box is gone for longer than the move waits.
        yield* Ref.set(servers.fates, [
          "arrives",
          "arrives",
          "arrives",
          ...Array.from({ length: 19 }, () => "lost" as const),
        ]);
        const failure = yield* a.handoff.start(move).pipe(Effect.flip);
        expect(failure.message).toContain("stopped answering");
        expect((yield* Ref.get(servers.parts)).map(({ type }) => type)).toContain("messages");
        yield* until(a, threadId, ({ thread }) => thread.handoff?.state === "failed");
        yield* Deferred.await(servers.discarded);
        expect(yield* leftovers).toBe(0);
        // The thread here works on.
        yield* send(a, threadId, "go-on", "Go on here.");
        yield* until(a, threadId, ({ runs }) => runs.at(-1)?.status === "completed");

        // One whose sender never came back is swept a day later.
        const source = { environmentId: laptop.environmentId, threadId, handoffId: "gone" };
        yield* b.arrival.part({ source, part: { type: "begin", digest: "x", total: 1 } });
        yield* b.arrival.part({
          source,
          part: {
            type: "messages",
            digest: "x",
            from: 0,
            messages: [{ role: "user", text: "Wish", createdAt: "2026-10-01T00:00:00.000Z" }],
          },
        });
        expect(yield* leftovers).toBeGreaterThan(0);
        yield* b.sql`UPDATE t3_fork_thread_arrivals SET updated_at = '2026-01-01T00:00:00.000Z'`;
        yield* b.arrival.sweep;
        expect(yield* leftovers).toBe(0);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("messages that wait go along once, and the copy left behind cannot change", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const servers = yield* makeServers();
      const { a, b } = servers;
      yield* servers.link("auto");
      yield* seedLead(a, servers.laptopRepo, 60);
      yield* seedQueue(a, [
        { id: "message:waiting", text: "WAITING WISH" },
        { id: snoozeTellMessageId("card"), text: "WAITING NOTICE" },
      ]);

      yield* a.tasks.upsert({
        title: "Nightly",
        prompt: "Look again.",
        enabled: true,
        schedule: { type: "interval", everyMs: 3_600_000 },
        projectId: laptopProject,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      });

      const departed = yield* a.handoff.start(move);
      if (departed.state !== "departed") throw new Error(departed.state);
      const there = departed.threadId;
      // Over a limited link nothing starts by itself until the user there wants it.
      expect((yield* b.tasks.list()).tasks).toMatchObject([
        { title: "Nightly", threadId: there, enabled: false, createdBy: "agent" },
      ]);
      const ran = yield* until(
        b,
        there,
        ({ runs }) => runs.length === 2 && runs.every(({ status }) => status === "completed"),
      );
      expect((yield* statementsOf(b, there)).map(({ text }) => text).slice(-1)).toEqual([
        "WAITING WISH",
      ]);
      expect(ran.messages.filter(({ text }) => text === "WAITING WISH")).toMatchObject([
        { createdBy: "user" },
      ]);
      expect((yield* Ref.get(b.turns)).map(({ text }) => text.includes("WAITING WISH"))).toEqual([
        true,
        false,
      ]);
      expect(yield* Ref.get(a.turns)).toHaveLength(0);
      const left = yield* a.orchestrator.getThreadProjection(threadId);
      expect(left.runs.map(({ status }) => status)).toEqual(["cancelled", "cancelled"]);

      const rewind = yield* a.orchestrator
        .dispatch({
          type: "checkpoint.rollback",
          commandId: CommandId.make("command:rewind"),
          threadId,
          scopeId: "scope:none" as never,
          checkpointId: "checkpoint:none" as never,
        })
        .pipe(Effect.flip);
      expect(rewind).toMatchObject({ cause: "This thread moved to Box. Continue it there." });
      const fork = ThreadId.make("thread:fork");
      yield* a.orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:create:fork"),
        threadId: fork,
        projectId: laptopProject,
        title: "Fork",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const { thread } = yield* a.projections.getThreadRecords(fork, []);
      yield* a.sink.write({
        events: [
          {
            id: EventId.make("seed:fork"),
            type: "thread.metadata-updated",
            threadId: fork,
            occurredAt: yield* DateTime.now,
            payload: {
              ...thread,
              lineage: {
                parentThreadId: threadId,
                relationshipToParent: "fork",
                rootThreadId: threadId,
              },
            },
          },
        ],
      });
      const merge = yield* a.orchestrator
        .dispatch({
          type: "thread.merge_back",
          commandId: CommandId.make("command:merge"),
          sourceThreadId: fork,
          targetThreadId: threadId,
          sourcePoint: { type: "latest_stable" },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.flip);
      expect(merge).toMatchObject({ cause: "This thread moved to Box. Continue it there." });
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a lead goes on from its brief, and its next one from the moved statements", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const servers = yield* makeServers();
      const { a, b } = servers;
      yield* servers.link();
      yield* seedLead(a, servers.laptopRepo, 60);
      const now = yield* DateTime.now;
      // Written when T3's notice still counted as the user's fourth message.
      const brief: StoredBrief = {
        noteRunId: "run:note",
        writtenAt: now,
        through: 4,
        unsorted: [3],
        unread: [],
        goal: "Ship the release.",
        decisions: [
          { id: "2", at: DateTime.makeUnsafe("2026-10-01T00:00:25Z"), quote: "Wish 25", about: "" },
        ],
        retired: [],
        rules: [],
        doneWhen: [],
        openQuestions: [],
        passedOn: [],
        promises: [],
        handover: "HANDOVER of the first machine",
      };
      const runId = RunId.make("run:fresh");
      const messageId = MessageId.make(`${FRESH_MESSAGE_PREFIX}run:note`);
      yield* a.sink.write({
        events: [
          {
            id: EventId.make("seed:fresh-message"),
            type: "message.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: {
              createdBy: "agent",
              creationSource: "server",
              id: messageId,
              threadId,
              runId,
              nodeId: null,
              role: "user",
              text: renderBrief(brief),
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("seed:fresh-run"),
            type: "run.created",
            threadId,
            runId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: runId,
              threadId,
              ordinal: 1,
              providerInstanceId: modelSelection.instanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: messageId,
              rootNodeId: null,
              activeAttemptId: null,
              status: "completed",
              freshContext: true,
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });

      const departed = yield* a.handoff.start(move);
      if (departed.state !== "departed") throw new Error(departed.state);
      const there = departed.threadId;
      const briefThere = latestBrief(there).pipe(Effect.provideService(SqlClient.SqlClient, b.sql));
      expect(yield* briefThere).toEqual(brief);

      yield* send(b, there, "next", "Newest wish");
      yield* until(b, there, ({ runs }) => runs.at(-1)?.status === "completed");
      const [first] = yield* Ref.get(b.turns);
      expect(first?.text).toContain("<lead_state>");
      expect(first?.text).toContain("HANDOVER of the first machine");
      expect(first?.text).toContain(movedRequestId(there, requestId));
      // Only a context that is still empty needs it.
      yield* send(b, there, "later", "Another wish");
      yield* until(
        b,
        there,
        ({ runs }) => runs.length === 2 && runs.at(-1)?.status === "completed",
      );
      expect((yield* Ref.get(b.turns))[1]?.text).not.toContain("<lead_state>");

      // The brief covers up to 4, so a new message numbered 4 would never be read back.
      const statements = yield* statementsOf(b, there);
      expect(statements.map(({ number, text }) => [number, text])).toEqual([
        [1, "Wish 0 zanzibar"],
        [2, "Wish 25 zanzibar"],
        [3, "Wish 50 zanzibar"],
        [5, "Newest wish"],
        [6, "Another wish"],
      ]);
      const asked = notePrompt({ previous: yield* briefThere, statements, problem: null });
      for (const words of ["Wish 50 zanzibar", "Newest wish", "Another wish"])
        expect(asked).toContain(words);
      const note: LeadNote = {
        goal: "Ship the release.",
        decisions: [
          { message: 3, quote: "Wish 50", about: "" },
          { message: 5, quote: "Newest wish", about: "" },
        ],
        replaced: [],
        finished: [],
        repeated: [],
        passedOn: [],
        promises: [],
        corrected: [],
        merged: [],
        enforced: [],
        ruleStates: [],
        noDecision: [6],
        rules: [],
        doneWhen: [],
        openQuestions: [],
        handover: "HANDOVER of the second machine",
      };
      const merged = mergeNote({
        value: note,
        noteRunId: "run:note-there",
        submittedAt: yield* DateTime.now,
        statements,
        previous: yield* briefThere,
      });
      if (!("brief" in merged)) throw new Error(merged.problem);
      yield* b.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "server",
        commandId: CommandId.make("command:fresh-there"),
        threadId: there,
        messageId: MessageId.make(`${FRESH_MESSAGE_PREFIX}run:note-there`),
        text: renderBrief(merged.brief),
        attachments: [],
        freshContext: true,
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(
        b,
        there,
        ({ runs }) => runs.length === 3 && runs.at(-1)?.status === "completed",
      );
      const next = yield* briefThere;
      expect(next?.handover).toBe("HANDOVER of the second machine");
      expect(next?.decisions.map(({ id }) => id)).toEqual(["2", "3", "5"]);
      expect(next?.through).toBe(6);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a watched pull request wakes the thread once, and only where it is now", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const servers = yield* makeServers();
      const { a, b } = servers;
      yield* servers.link();
      yield* seedLead(a, servers.laptopRepo, 60, { lead: false });
      const pullRequest = { host: "github.com", repository: "team/app", number: 7 };
      const url = "https://github.com/team/app/pull/7";
      yield* a.orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("command:watch"),
        threadId,
        ...pullRequest,
        watching: true,
        link: { url, source: "agent" },
      });
      const checks = yield* Ref.make<"success" | "failure">("success");
      const at = "2026-10-02T12:00:00.000Z";
      const read = Effect.map(Ref.get(checks), (status) => ({
        provider: SourceControlProviderKind.make("github"),
        capabilities: { checksAlwaysReport: true },
        projectId: laptopProject,
        repository: "team/app",
        number: 7,
        title: "Watched",
        body: "",
        url,
        author: { login: "someone", name: null, avatarUrl: null },
        state: "open",
        isDraft: false,
        mergeability: "mergeable",
        headBranch: "feature",
        headSha: "abc1234def",
        baseBranch: "main",
        createdAt: at,
        updatedAt: at,
        mergedAt: null,
        closedAt: null,
        reviewers: [],
        labels: [],
        checks: [{ name: "lint", status, description: null, url: null, required: true }],
        viewer: "someone",
      })) as unknown as Effect.Effect<PullRequestDetail>;
      const watchOf = (side: Side, id: ThreadId) =>
        Effect.map(
          side.projections.getThreadRecords(id, []),
          ({ thread }) => thread.pullRequests?.[0]?.watch,
        );
      const wakesOf = (side: Side, id: ThreadId) =>
        Effect.map(side.projections.getThreadRecords(id, ["messages"]), ({ messages }) =>
          messages.flatMap(({ notification }) => notification?.summary ?? []),
        );
      const watchesHere = yield* startWatches(a, read);
      const watchesThere = yield* startWatches(b, read);
      yield* watchesHere.sweep;
      expect(yield* watchOf(a, threadId)).toMatchObject({ passed: true });

      // It fails while the thread is on its way, when neither side looks.
      yield* Ref.set(servers.fates, ["arrives", "never answered"]);
      yield* a.handoff.start(move).pipe(Effect.forkScoped);
      yield* Deferred.await(servers.waiting);
      yield* Ref.set(checks, "failure");
      yield* watchesHere.sweep;
      expect(yield* wakesOf(a, threadId)).toEqual([]);
      yield* servers.restartLaptop;
      const { thread } = yield* until(
        a,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
      if (thread.handoff?.state !== "departed") throw new Error("not departed");
      const there = thread.handoff.threadId;
      // Its arrival alone makes the other machine look.
      yield* until(b, there, ({ messages }) => messages.some(({ notification }) => notification));
      yield* watchesThere.sweep;
      yield* watchesHere.sweep;
      yield* watchesThere.sweep;
      expect(yield* wakesOf(b, there)).toEqual(["#7: checks failed"]);
      expect(yield* wakesOf(a, threadId)).toEqual([]);
      expect(yield* watchOf(a, threadId)).toBeUndefined();
      expect(yield* watchOf(b, there)).toMatchObject({ failedChecks: ["lint"] });
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a moved question rings once, and a snoozed one only where it is now", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const servers = yield* makeServers();
      const { a, b } = servers;
      yield* servers.link();
      const here = yield* startPush(a);
      const there = yield* startPush(b);
      const passed = (minutes: number) =>
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- on a clock that runs 60 times as fast; that nothing rings has no event to await
        Effect.sleep(`${minutes} minutes`).pipe(Effect.provideService(Clock.Clock, here.clock));
      const start = yield* Clock.currentTimeMillis;
      yield* seedLead(a, servers.laptopRepo, 60, { snoozedUntil: start + 8 * 60_000 });
      const open = RuntimeRequestId.make("ask-user:00000000-0000-4000-8000-000000000002");
      yield* a.sink.write({
        events: cardEvents(open, "Ship today?", 99, yield* DateTime.now),
      });
      yield* passed(3);
      expect(here.rang).toHaveLength(1);
      expect(here.rang[0]).toContain("Ship today?");

      const departed = yield* a.handoff.start(move);
      expect(departed.state).toBe("departed");
      yield* passed(1);
      expect(there.rang).toEqual([]);
      yield* passed(8);
      expect(there.rang).toHaveLength(1);
      expect(there.rang[0]).toContain("Which color?");
      expect(here.rang).toHaveLength(1);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a lead stays when the other machine would lose parts of it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const servers = yield* makeServers({ box: descriptorWithoutWholeImport });
      yield* servers.link();
      yield* seedLead(servers.a, servers.laptopRepo, 60);
      const { options } = yield* servers.a.handoff.options(threadId);
      expect(options).toMatchObject([
        { reason: expect.stringContaining("Update T3 Code on Box first.") },
      ]);
      const refusal = yield* servers.a.handoff.start(move).pipe(Effect.flip);
      expect(refusal.message).toContain("Update T3 Code on Box first.");
      const { thread } = yield* servers.a.projections.getThreadRecords(threadId, []);
      expect(thread.handoff).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it("an import that does not say who wrote its prompts is refused", () => {
  const messages = [{ role: "user" as const, text: "Report", createdAt: "2026-10-01T00:00:00Z" }];
  const source = { environmentId: laptop.environmentId, threadId, handoffId: "old" };
  const input = { source, projectId: boxProject, title: "Old", modelSelection, messages };
  expect(hasUnknownAuthors(input)).toBe(true);
  expect(hasUnknownAuthors({ ...input, source: { ...source, authorsKnown: true } })).toBe(false);
});
