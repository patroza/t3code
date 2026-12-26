import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { checkInTaskId, LEAD_THREAD_TAG, timeZoneTag } from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  makeMessage,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  TEST_MODEL_SELECTION,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makeScheduledTaskServiceLayer } from "../../testkit/ScheduledTaskHarness.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const LEAD = ThreadId.make("lead");
const PROJECT = ProjectId.make("project");
const TASK = ScheduledTaskId.make(checkInTaskId(LEAD));
/** In Berlin, where the user is, it is an hour later. */
const at = (time: string) => DateTime.makeUnsafe(`2026-12-25T${time}:00.000Z`);

const thread = (id: string, overrides: Partial<OrchestrationV2AppThread> = {}) =>
  threadCreatedEvent(
    `created:${id}`,
    makeThread(ThreadId.make(id), at("06:00"), { projectId: PROJECT, ...overrides }),
  );
const lead = (overrides: Partial<OrchestrationV2AppThread> = {}) =>
  thread(LEAD, { tags: [LEAD_THREAD_TAG, timeZoneTag("Europe/Berlin")], ...overrides });
const child = (id: string) =>
  thread(id, {
    lineage: { parentThreadId: LEAD, relationshipToParent: "subagent", rootThreadId: LEAD },
  });

/** A turn from `from`, still running without `to`. */
const turn = (
  id: string,
  ordinal: number,
  from: string,
  to: string | null,
  createdBy: "user" | "agent" = "agent",
): ReadonlyArray<OrchestrationV2DomainEvent> => {
  const threadId = ThreadId.make(id);
  const runId = RunId.make(`run:${id}:${ordinal}`);
  const messageId = MessageId.make(`message:${runId}`);
  return [
    messageUpdatedEvent(
      `asked:${runId}`,
      makeMessage(threadId, messageId, at(from), { role: "user", runId, createdBy }),
    ),
    runEvent(
      `ran:${runId}`,
      "run.created",
      makeRun(threadId, runId, at(from), {
        ordinal,
        status: to === null ? "running" : "completed",
        completedAt: to === null ? null : at(to),
      }),
    ),
  ];
};

const card = (id: string, time: string): OrchestrationV2DomainEvent => ({
  id: EventId.make(`card:${id}`),
  type: "runtime-request.updated",
  threadId: ThreadId.make(id),
  occurredAt: at(time),
  payload: {
    id: RuntimeRequestId.make(`ask-user:${id}`),
    nodeId: NodeId.make(`node:${id}`),
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "user_input",
    status: "pending",
    responseCapability: { type: "message" },
    createdAt: at(time),
    resolvedAt: null,
  },
});

const LEAD_TURN = turn(LEAD, 1, "06:00", "06:30", "user");
const AT_WORK = [child("speed"), ...turn("speed", 1, "06:10", null)];
const FINISHED = [child("coupon"), ...turn("coupon", 1, "06:10", "08:30")];

/** Switches check-ins on, every hour, and lets the scheduler look at each of `looks`. */
const run = Effect.fnUntraced(function* (input: {
  readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  readonly on?: string;
  readonly looks?: ReadonlyArray<string>;
  readonly off?: boolean;
}) {
  const sql = yield* SqlClient.SqlClient;
  const sent: Array<string> = [];
  const layer = makeScheduledTaskServiceLayer({
    sql,
    decorateThreadManagement: (real) => ({
      ...real,
      // Stores the message as a lead's queue does, without a provider to run it.
      sendToThread: (message) =>
        Effect.gen(function* () {
          sent.push(message.text);
          assert.equal(message.createdBy, "user");
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* sql`INSERT INTO orchestration_v2_projection_messages ${sql.insert({
            message_id: message.messageId!,
            thread_id: message.threadId,
            run_id: null,
            node_id: null,
            role: "user",
            streaming: 0,
            created_at: now,
            updated_at: now,
            payload_json: "{}",
          })}`.pipe(Effect.orDie);
          return { delivery: "queued" } as never;
        }),
    }),
  });
  yield* TestClock.setTime(DateTime.toEpochMillis(at(input.on ?? "08:00")));
  yield* Effect.gen(function* () {
    yield* (yield* EventSink.EventSinkV2).write({ events: [...input.events] });
    const service = yield* ScheduledTaskService.ScheduledTaskService;
    yield* service.upsert({
      id: TASK,
      title: "Check-in",
      prompt: "Check in.",
      enabled: true,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId: PROJECT,
      threadId: LEAD,
      workspaceStrategy: { type: "root" },
      modelSelection: TEST_MODEL_SELECTION,
      runtimeMode: "full-access",
      interactionMode: "default",
    });
    if (input.off) yield* service.setEnabled({ id: TASK, enabled: false });
  }).pipe(Effect.provide(layer, { local: true }));
  for (const look of input.looks ?? ["09:00"]) {
    yield* TestClock.setTime(DateTime.toEpochMillis(at(look)));
    // A new service each time, as after a restart. It looks 5 seconds after it starts.
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* TestClock.adjust("6 seconds");
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* service.subscribeList().pipe(
        Stream.filter(({ tasks }) => (tasks[0]?.nextRunAt ?? now) >= now),
        Stream.runHead,
      );
    }).pipe(Effect.provide(layer, { local: true }));
  }
  const [row] = yield* sql<{ readonly next: string | null }>`
    SELECT next_run_at AS next FROM scheduled_tasks WHERE task_id = ${TASK}`;
  return { sent, next: row?.next?.slice(0, 16) ?? null };
}, Effect.provide(SqlitePersistence.layerMemory));

it.effect("asks a lead to check in when something changed since the last time", () =>
  Effect.gen(function* () {
    const { sent, next } = yield* run({
      events: [lead(), ...LEAD_TURN, ...AT_WORK, ...FINISHED],
      looks: ["09:00", "10:00"],
    });
    // Nothing happened between the first and the second, which a restart came before.
    assert.equal(sent.length, 1);
    assert.include(sent[0], "The last check-in was at 2026-12-25T08:00:00.000Z");
    assert.isTrue(sent[0]!.endsWith("Check in."));
    assert.equal(next, "2026-12-25T11:00");
  }),
);

it.effect.each([
  { name: "nothing changed", events: [lead(), ...LEAD_TURN, ...AT_WORK] },
  {
    name: "the only change is a card the user sees",
    events: [lead(), ...LEAD_TURN, ...AT_WORK, card("speed", "08:30")],
  },
  {
    name: "the lead wrote to the user after the change",
    events: [
      lead(),
      ...LEAD_TURN,
      ...AT_WORK,
      ...FINISHED,
      ...turn(LEAD, 2, "08:40", "08:45", "user"),
    ],
  },
  { name: "all its threads rest", events: [lead(), ...LEAD_TURN, ...FINISHED] },
  {
    name: "the user settled it",
    events: [
      lead({ settledOverride: "settled", settledAt: at("08:40") }),
      ...LEAD_TURN,
      ...AT_WORK,
      ...FINISHED,
    ],
  },
  {
    name: "it leads no more",
    events: [lead({ tags: [] }), ...LEAD_TURN, ...AT_WORK, ...FINISHED],
  },
])("leaves the lead alone when $name", ({ events }) =>
  Effect.gen(function* () {
    assert.deepEqual(yield* run({ events }), { sent: [], next: "2026-12-25T10:00" });
  }),
);

it.effect("sends nothing once switched off", () =>
  Effect.gen(function* () {
    const events = [lead(), ...LEAD_TURN, ...AT_WORK, ...FINISHED];
    assert.deepEqual(yield* run({ events, off: true }), { sent: [], next: null });
  }),
);

it.effect("waits for a lead that works or talks with the user", () =>
  Effect.gen(function* () {
    const works = yield* run({
      events: [lead(), ...LEAD_TURN, ...turn(LEAD, 2, "08:50", null), ...AT_WORK, ...FINISHED],
    });
    assert.deepEqual(works, { sent: [], next: "2026-12-25T09:02" });
    const events = [
      lead(),
      ...LEAD_TURN,
      ...turn(LEAD, 2, "08:54", "08:55", "user"),
      ...AT_WORK,
      child("messages"),
      ...turn("messages", 1, "06:10", "08:58"),
    ];
    assert.deepEqual(yield* run({ events }), { sent: [], next: "2026-12-25T09:02" });
    assert.equal((yield* run({ events, looks: ["09:00", "09:05"] })).sent.length, 1);
  }),
);

it.effect("keeps quiet in the user's night", () =>
  Effect.gen(function* () {
    // 21:15 is 22:15 for the user, whose night ends at 06:00 here.
    const night = yield* run({
      on: "20:15",
      events: [
        lead(),
        ...LEAD_TURN,
        ...AT_WORK,
        child("coupon"),
        ...turn("coupon", 1, "06:10", "20:30"),
      ],
      looks: ["21:15", "23:30"],
    });
    assert.deepEqual(night, { sent: [], next: "2026-12-26T06:00" });
  }),
);
