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
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { expect, it } from "@effect/vitest";
import {
  checkInTaskId,
  isLeadThread,
  LEAD_THREAD_TAG,
  ledByTag,
} from "@t3tools/shared/leadThreads";
import { filterLeadTurnItems } from "@t3tools/shared/leadView";
import { movedRequestId } from "@t3tools/shared/movedThread";
import { snoozedUntil, snoozeTag, snoozeTellMessageId } from "@t3tools/shared/questionSnooze";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import { hasUnknownAuthors } from "../../mcp/importAuthorsFork.ts";
import { importedMessageEvents } from "../../orchestration-v2/importedHistory.ts";
import { userStatements } from "../../orchestration-v2/LeadBriefStoreFork.ts";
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
  until,
} from "./WholeThreadMoveFork.testkit.ts";

const threadId = ThreadId.make("thread:lead");
const requestId = RuntimeRequestId.make("ask-user:00000000-0000-4000-8000-000000000001");
const SNOOZED_UNTIL = Date.UTC(2100, 0, 1);

/** Every 25th message is the user's; the rest are agents' reports and replies. */
const HISTORY = 2_600;
const typed = (index: number) => index % 25 === 0;

/** A lead with a history longer than an ordinary move carries, and an open, snoozed question. */
const seedLead = Effect.fn("seedLead")(function* (a: Side, repo: string, messages = HISTORY) {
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
  const nodeId = NodeId.make(`node:${requestId}`);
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
    {
      id: EventId.make("seed:node"),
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
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    },
    {
      id: EventId.make("seed:card"),
      type: "turn-item.updated",
      threadId,
      nodeId,
      occurredAt: now,
      payload: {
        ...place,
        id: TurnItemId.make(`turn-item:${requestId}`),
        nodeId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: messages + 2,
        status: "waiting",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "user_input_request",
        requestId,
        questions: [
          {
            id: "color",
            header: "Color",
            question: "Which color?",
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
      id: EventId.make("seed:request"),
      type: "runtime-request.updated",
      threadId,
      nodeId,
      occurredAt: now,
      payload: {
        id: requestId,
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
    {
      id: EventId.make("seed:tags"),
      type: "thread.tags-updated",
      threadId,
      occurredAt: now,
      payload: {
        ...thread,
        tags: [
          LEAD_THREAD_TAG,
          "release",
          ledByTag("thread:stays"),
          snoozeTag(requestId, SNOOZED_UNTIL, "abcd"),
        ],
        leadSince: DateTime.makeUnsafe(Date.UTC(2026, 9, 1)),
      },
    },
  ];
  yield* a.sink.write({ events });
});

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
      expect(texts.find(({ text }) => text.startsWith("T3 NOTICE"))?.createdBy).toBe("agent");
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
      expect(answered.messages.at(-2)?.createdBy ?? "user").toBe("user");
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
            [...DELETED_THREAD_CONTENT_TABLES, "t3_fork_thread_arrivals"],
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
      // A message that waits while nothing runs, as a report to a lead does.
      const now = yield* DateTime.now;
      const runId = RunId.make("run:waiting");
      const messageId = MessageId.make("message:waiting");
      yield* a.sink.write({
        events: [
          {
            id: EventId.make("seed:waiting-message"),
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
              text: "WAITING WISH",
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("seed:waiting-run"),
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
              status: "queued",
              queuePosition: 1,
              requestedAt: now,
              startedAt: null,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });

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
      const ran = yield* until(b, there, ({ runs }) => runs.at(-1)?.status === "completed");
      expect(ran.messages.filter(({ text }) => text === "WAITING WISH")).toMatchObject([
        { createdBy: "user" },
      ]);
      expect((yield* Ref.get(b.turns)).map(({ text }) => text.includes("WAITING WISH"))).toEqual([
        true,
      ]);
      expect(yield* Ref.get(a.turns)).toHaveLength(0);
      const left = yield* a.orchestrator.getThreadProjection(threadId);
      expect(left.runs).toMatchObject([{ status: "cancelled" }]);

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
