import { assert, describe, it } from "@effect/vitest";
import { RuntimeRequestId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { LEAD_THREAD_TAG } from "@t3tools/shared/leadThreads";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import * as LeadReportsWorker from "../src/orchestration-v2/LeadReportsWorkerFork.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import type { CommandBuilder } from "../testkit/story/ThreadCommands.ts";

const noop = (threadId: ThreadId, label: string, work: Effect.Effect<void>): CommandBuilder => ({
  _tag: "CommandBuilder",
  label,
  threadId,
  build: (ctx, tid) =>
    Effect.as(work, {
      type: "thread.auto-settle.set",
      commandId: ctx.nextCommandId("noop"),
      threadId: tid,
      enabled: true,
    }),
});

const tagLead = (threadId: ThreadId): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: "make it a lead",
  threadId,
  build: (ctx, tid) =>
    Effect.succeed({
      type: "thread.tag.set",
      commandId: ctx.nextCommandId("tag"),
      threadId: tid,
      tag: LEAD_THREAD_TAG,
      tagged: true,
    }),
});

const MINUTE = 60_000;

/** The user answers a card, as a client sends it. */
const answers = (threadId: ThreadId, requestId: string): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: `answer ${requestId}`,
  threadId,
  build: (ctx, tid) =>
    Effect.succeed({
      type: "runtime-request.respond",
      commandId: ctx.nextCommandId("answer"),
      threadId: tid,
      requestId: RuntimeRequestId.make(requestId),
      createdBy: "user",
      creationSource: "web",
      answers: { answer: "the blue one" },
    }),
});

/** Stories run no background workers, so this step does what the worker does when it wakes. */
const makeFixture = (name: string, options: Partial<Parameters<typeof Story.make>[0]> = {}) => {
  let projections: ProjectionStore.ProjectionStoreV2["Service"] | undefined;
  let stopping = false;
  return {
    /** While the server stops, nothing gets to react to the end of a turn any more. */
    stops: (threadId: ThreadId, value: boolean): CommandBuilder =>
      noop(
        threadId,
        value ? "the server stops" : "the server is back",
        Effect.sync(() => {
          stopping = value;
        }),
      ),
    story: Story.make({
      // Idle sessions stay loaded, so the stories need not answer for putting them away.
      providers: { codex: { idleTimeoutMs: 24 * 60 * MINUTE } },
      ...options,
      name,
      wrapProjectionStore: (store: ProjectionStore.ProjectionStoreV2["Service"]) => {
        projections = {
          ...store,
          getThreadRecords: (threadId, records, filter) =>
            stopping && filter?.turnItemTypes?.includes("notification")
              ? Effect.die("the server stopped")
              : store.getThreadRecords(threadId, records, filter),
        };
        return projections;
      },
    }),
    /** What thread lists show, read as they are and derived from the whole thread. */
    shell: (threadId: ThreadId, status: string): CommandBuilder => ({
      _tag: "CommandBuilder",
      label: `the lead shows ${status}`,
      threadId,
      build: Effect.fnUntraced(function* (ctx, tid) {
        const stored = yield* projections!.getThreadShell(tid);
        const whole = yield* projections!.getThreadProjection(tid);
        const derived = ProjectionStore.threadShellFromProjection(whole);
        assert.equal(stored?.status, status);
        assert.equal(derived.status, status);
        assert.equal(stored?.latestRunId, derived.latestRunId);
        return {
          type: "thread.auto-settle.set" as const,
          commandId: ctx.nextCommandId("noop"),
          threadId: tid,
          enabled: true,
        };
      }, Effect.orDie),
    }),
    /** The worker looks at the lead, and has to look again in `againInMs`, or waits for an event. */
    worker: (threadId: ThreadId, againInMs: number | null = null): CommandBuilder => ({
      _tag: "CommandBuilder",
      label: `lead reports worker, again in ${againInMs}`,
      threadId,
      build: Effect.fnUntraced(function* (ctx, tid) {
        const { step } = yield* LeadReportsWorker.make.pipe(
          Effect.provideService(Orchestrator.OrchestratorV2, ctx.orchestrator),
          Effect.provideService(ProjectionStore.ProjectionStoreV2, projections!),
        );
        assert.equal(yield* step(tid).pipe(Effect.orDie), againInMs);
        return {
          type: "thread.auto-settle.set",
          commandId: ctx.nextCommandId("noop"),
          threadId: tid,
          enabled: true,
        };
      }),
    }),
  };
};

const from = (sender: string) =>
  ({
    createdBy: "agent",
    creationSource: "mcp",
    senderThreadId: ThreadId.make(sender),
    deliveryIntent: "auto",
  }) as const;
/** Asked for a turn of its own. */
const queued = (sender: string) => {
  const { deliveryIntent: _, ...message } = from(sender);
  return message;
};
const failure = {
  createdBy: "agent",
  creationSource: "server",
  notification: {
    source: { kind: "monitor" },
    outcome: "failed",
    summary: "#7: checks failed",
  },
} as const;

const texts = (p: OrchestrationV2ThreadProjection) =>
  p.messages.filter(({ role }) => role === "user").map(({ text }) => text);

describe("reports to a lead", () => {
  const idleLead = (lead: ThreadId) => [
    Story.runningTurn(lead, "launch checkout"),
    Story.when(tagLead(lead)),
    Story.emit(Provider.turnCompleted(lead)),
    Story.advance("1 second"),
  ];
  const ends = (thread: ThreadId) => [
    Story.advance("1 second"),
    Story.emit(Provider.turnCompleted(thread)),
  ];

  it.effect(
    "waits up to two minutes for others while the lead is idle, then all arrive together",
    () => {
      const { story, worker } = makeFixture("reports-idle");
      const lead = Thread.ref("idle-lead");
      const child = Thread.ref("idle-child");
      return story(
        Story.runningTurn(lead, "launch checkout"),
        Story.when(tagLead(lead)),
        Story.when(Thread.delegate(lead, "free shipping", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /free shipping/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.advance("1 second"),
        Story.when(Thread.send(lead, "first from A", from("agent-a"))),
        Story.when(worker(lead, 2 * MINUTE)),
        Story.advance("30 seconds"),
        Story.emit(Provider.assistantMessage(child, "SHIPPING_DONE")),
        Story.emit(Provider.turnCompleted(child)),
        Story.when(Thread.send(lead, "second from A", from("agent-a"))),
        Story.when(
          Thread.send(lead, "hourly check", { scheduledTaskId: ScheduledTaskId.make("hourly") }),
        ),
        // Counted from the first one.
        Story.when(worker(lead, 90_000)),
        Story.runs(lead, ["completed", "queued", "queued", "queued", "queued"]),
        Story.projection(lead, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "claimed");
        }),
        Story.advance("90 seconds"),
        Story.when(worker(lead)),
        Story.call(Provider.startTurn, {
          threadId: lead,
          text: /4 reports arrived together[\s\S]*<report number="1" of="4"[\s\S]*<report number="4" of="4"/,
        }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(lead)),
        Story.projection(lead, (p) => {
          assert.equal(p.runs.filter((run) => run.status === "running").length, 1);
          assert.equal(p.runs.filter((run) => run.status === "queued").length, 0);
          assert.equal(p.subagents[0]?.completionDelivery?.state, "claimed");
        }),
        ...ends(lead),
        Story.when(worker(lead)),
        Story.projection(lead, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
          assert.equal(p.runs.filter((run) => run.status === "queued").length, 0);
          assert.equal(p.runs.filter((run) => run.status === "completed").length, 2);
          assert.equal(texts(p).filter((text) => text.includes("SHIPPING_DONE")).length, 1);
        }),
      );
    },
  );

  it.effect("names each sender and keeps the order within one", () => {
    const { story, worker } = makeFixture("reports-names");
    const lead = Thread.ref("named-lead");
    return story(
      ...idleLead(lead),
      Story.when(Thread.send(lead, "one", from("agent-a"))),
      Story.when(Thread.send(lead, "two", from("agent-b"))),
      Story.when(Thread.send(lead, "three", from("agent-a"))),
      Story.advance("2 minutes"),
      Story.when(worker(lead)),
      Story.turnStarts(
        lead,
        /from="the agent in thread agent-a">[\s\S]*one\n<\/report>[\s\S]*from="the agent in thread agent-b">[\s\S]*two\n<\/report>[\s\S]*from="the agent in thread agent-a">[\s\S]*three\n<\/report>$/,
      ),
      ...ends(lead),
      Story.when(worker(lead)),
    );
  });

  it.effect("lets the user go first, and brings the reports after the answer", () => {
    const { story, worker } = makeFixture("reports-user-first");
    const lead = Thread.ref("user-lead");
    return story(
      ...idleLead(lead),
      Story.when(Thread.send(lead, "report A", from("agent-a"))),
      Story.when(Thread.send(lead, "how is it going?")),
      Story.turnStarts(lead, /^(?![\s\S]*report A)[\s\S]*how is it going\?$/),
      Story.when(Thread.send(lead, "report B", from("agent-b"))),
      Story.when(worker(lead, 5 * MINUTE)),
      ...ends(lead),
      // The end of the turn brings them, without the worker.
      Story.turnStarts(lead, /2 reports arrived together[\s\S]*report A[\s\S]*report B/),
      ...ends(lead),
      Story.when(worker(lead)),
    );
  });

  it.effect("lets a message of the user's that had to wait pass earlier reports", () => {
    const { story, worker } = makeFixture("reports-user-passes");
    const lead = Thread.ref("passing-lead");
    return story(
      ...idleLead(lead),
      Story.when(Thread.send(lead, "report A", from("agent-a"))),
      Story.when(Thread.send(lead, "first question")),
      Story.turnStarts(lead, /first question$/),
      Story.when(Thread.send(lead, "second question")),
      ...ends(lead),
      Story.turnStarts(lead, /^(?![\s\S]*report A)[\s\S]*second question$/),
      ...ends(lead),
      Story.turnStarts(lead, /report A$/),
      ...ends(lead),
      Story.when(worker(lead)),
    );
  });

  it.effect("steers them into a long answer after five minutes", () => {
    const { story, worker } = makeFixture("reports-long-answer");
    const lead = Thread.ref("long-lead");
    return story(
      Story.runningTurn(lead, "a big question"),
      Story.when(tagLead(lead)),
      Story.when(Thread.send(lead, "report A", from("agent-a"))),
      Story.advance("4 minutes"),
      Story.when(Thread.send(lead, "report B", from("agent-b"))),
      Story.when(worker(lead, MINUTE)),
      // The user goes on writing, which does not start the wait over.
      Story.when(Thread.steer(lead, "and one more thing")),
      Story.call(Provider.steerTurn, { threadId: lead, text: /one more thing/ }),
      Story.succeed(Provider.steerTurn),
      Story.when(worker(lead, MINUTE)),
      Story.advance("1 minute"),
      Story.when(worker(lead)),
      Story.call(Provider.steerTurn, { threadId: lead, text: /report A/ }),
      Story.succeed(Provider.steerTurn),
      Story.call(Provider.steerTurn, { threadId: lead, text: /report B/ }),
      Story.succeed(Provider.steerTurn),
      ...ends(lead),
      Story.when(worker(lead)),
      Story.projection(lead, (p) => {
        assert.equal(p.runs.filter((run) => run.status === "completed").length, 1);
        assert.equal(p.runs.filter((run) => run.status === "queued").length, 0);
      }),
    );
  });

  it.effect("steers a report into a turn that only handles reports", () => {
    const { story, worker } = makeFixture("reports-steer");
    const lead = Thread.ref("steered-lead");
    const child = Thread.ref("steered-child");
    return story(
      Story.runningTurn(lead, "launch checkout"),
      Story.when(tagLead(lead)),
      Story.when(Thread.delegate(lead, "free shipping", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /free shipping/),
      Story.emit(Provider.turnCompleted(lead)),
      Story.advance("1 second"),
      Story.when(Thread.send(lead, "report A", from("agent-a"))),
      Story.advance("2 minutes"),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /report A$/),
      Story.when(Thread.send(lead, "report B", from("agent-b"))),
      Story.call(Provider.steerTurn, { threadId: lead, text: /report B/ }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.assistantMessage(child, "SHIPPING_DONE")),
      Story.emit(Provider.turnCompleted(child)),
      Story.call(Provider.steerTurn, { threadId: lead, delegatedCompletion: true }),
      Story.succeed(Provider.steerTurn),
      Story.projection(lead, (p) => {
        assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
      }),
      ...ends(lead),
      Story.when(worker(lead)),
      Story.runs(lead, ["completed", "completed"]),
    );
  });

  it.effect("brings a child's result again that a stopping server kept from being read", () => {
    const { story, worker, stops } = makeFixture("reports-unread-restart");
    const lead = Thread.ref("cut-off-lead");
    const child = Thread.ref("cut-off-child");
    const counts = (delivery: "delivered", messages: number) =>
      Story.projection(lead, (p) => {
        assert.equal(p.subagents[0]?.completionDelivery?.state, delivery);
        assert.lengthOf(
          texts(p).filter((text) => text.includes("SHIPPING_DONE")),
          messages,
        );
      });
    return story(
      Story.runningTurn(lead, "launch checkout"),
      Story.when(tagLead(lead)),
      Story.when(Thread.delegate(lead, "free shipping", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /free shipping/),
      ...ends(lead),
      Story.when(Thread.send(lead, "report A", from("agent-a"))),
      Story.advance("2 minutes"),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /report A$/),
      Story.emit(Provider.assistantMessage(child, "SHIPPING_DONE")),
      Story.emit(Provider.turnCompleted(child)),
      Story.call(Provider.steerTurn, { threadId: lead, delegatedCompletion: true }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(lead, { status: "pending" })),
      Story.when(stops(lead, true)),
      Story.reconcile("shutdown"),
      Story.when(stops(lead, false)),
      // The provider took it, so it counts as delivered, but the agent never read it.
      counts("delivered", 1),

      Story.reconcile("startup"),
      Story.resumeQueuedRuns(),
      Story.advance("2 minutes"),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /SHIPPING_DONE/),
      ...ends(lead),
      Story.when(worker(lead)),
      counts("delivered", 2),
      Story.reconcile("startup"),
      counts("delivered", 2),
    );
  });

  it.effect("goes on while a card is open, and starts the answer to it at once", () => {
    const { story, worker } = makeFixture("reports-card");
    const lead = Thread.ref("card-lead");
    return story(
      Story.runningTurn(lead, "a big question"),
      Story.when(tagLead(lead)),
      Story.emit(Provider.userInputRequest(lead, { id: "which", responseMode: "message" })),
      Story.emit(
        Provider.turnItem(lead, {
          id: "item:which",
          type: "user_input_request",
          status: "waiting",
          title: null,
          requestId: RuntimeRequestId.make("which"),
          questions: [{ id: "answer", header: "Question", question: "Which one?", options: [] }],
          responseMode: "message",
        } as unknown as Parameters<typeof Provider.turnItem>[1]),
      ),
      Story.when(Thread.send(lead, "report A", from("agent-a"))),
      Story.advance("5 minutes"),
      Story.when(worker(lead)),
      Story.call(Provider.steerTurn, { threadId: lead, text: /report A/ }),
      Story.succeed(Provider.steerTurn),
      ...ends(lead),
      Story.when(Thread.send(lead, "report B", from("agent-b"))),
      Story.when(worker(lead, 2 * MINUTE)),
      Story.when(answers(lead, "which")),
      Story.turnStarts(lead, /^(?![\s\S]*report B)[\s\S]*/),
      Story.projection(lead, (p) => {
        assert.equal(p.runs.filter((run) => run.status === "queued").length, 1);
        assert.isTrue(p.messages.some(({ id }) => id.startsWith("async-answer:")));
      }),
      ...ends(lead),
      Story.turnStarts(lead, /report B$/),
      ...ends(lead),
    );
  });

  it.effect("keeps them for after the turn where the provider cannot steer", () => {
    const { story, worker } = makeFixture("reports-no-steer", {
      providers: {
        codex: {
          idleTimeoutMs: 24 * 60 * MINUTE,
          capabilities: { turns: { supportsActiveSteering: false } },
        },
      },
    } as never);
    const lead = Thread.ref("queueing-lead");
    return story(
      Story.runningTurn(lead, "a big question"),
      Story.when(tagLead(lead)),
      Story.when(Thread.queue(lead, "report A", from("agent-a"))),
      Story.when(Thread.queue(lead, "report B", from("agent-b"))),
      Story.advance("6 minutes"),
      Story.when(worker(lead)),
      Story.runs(lead, ["running", "queued", "queued"]),
      ...ends(lead),
      Story.turnStarts(lead, /2 reports arrived together/),
      ...ends(lead),
    );
  });

  it.effect("does not let a failure wait, and takes the others along", () => {
    const { story, worker } = makeFixture("reports-failure");
    const lead = Thread.ref("failing-checks-lead");
    const busy = Thread.ref("busy-lead");
    return story(
      ...idleLead(lead),
      Story.when(Thread.send(lead, "report A", from("agent-a"))),
      Story.when(Thread.queue(lead, "CHECKS_FAILED", failure)),
      Story.turnStarts(lead, /CHECKS_FAILED/),
      Story.when(worker(lead)),
      Story.call(Provider.steerTurn, { threadId: lead, text: /report A/ }),
      Story.succeed(Provider.steerTurn),
      ...ends(lead),
      Story.when(worker(lead)),

      Story.runningTurn(busy, "a big question"),
      Story.when(tagLead(busy)),
      Story.when(Thread.queue(busy, "CHECKS_FAILED", failure)),
      Story.call(Provider.steerTurn, { threadId: busy, text: /CHECKS_FAILED/ }),
      Story.succeed(Provider.steerTurn),
      ...ends(busy),
    );
  });

  it.effect("loses and doubles nothing when the joined turn never reaches the provider", () => {
    const { story, worker } = makeFixture("reports-start-fails");
    const lead = Thread.ref("unlucky-lead");
    const child = Thread.ref("unlucky-child");
    return story(
      Story.runningTurn(lead, "launch checkout"),
      Story.when(tagLead(lead)),
      Story.when(Thread.delegate(lead, "free shipping", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /free shipping/),
      Story.emit(Provider.turnCompleted(lead)),
      Story.advance("1 second"),
      Story.when(Thread.send(lead, "report A", from("agent-a"))),
      Story.when(Thread.send(lead, "report B", from("agent-b"))),
      Story.emit(Provider.assistantMessage(child, "SHIPPING_DONE")),
      Story.emit(Provider.turnCompleted(child)),
      Story.advance("2 minutes"),
      Story.when(worker(lead)),
      Story.call(Provider.startTurn, { threadId: lead, text: /3 reports arrived together/ }),
      Story.fail(Provider.startTurn, Provider.startError("session died")),
      Story.projection(lead, (p) => {
        assert.notEqual(p.subagents[0]?.completionDelivery?.state, "delivered");
      }),
      Story.advance("5 seconds"),
      Story.projection(lead, (p) => {
        assert.deepEqual(
          p.runs.slice(-3).map((run) => run.status),
          ["queued", "queued", "queued"],
        );
      }),
      Story.advance("2 minutes"),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /3 reports arrived together/),
      ...ends(lead),
      Story.projection(lead, (p) => {
        assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
        assert.equal(p.runs.filter((run) => run.status === "queued").length, 0);
        assert.equal(texts(p).filter((text) => text.startsWith("report")).length, 2);
      }),

      // The same for a report that began the turn itself.
      Story.when(Thread.send(lead, "report C", from("agent-c"))),
      Story.advance("2 minutes"),
      Story.when(worker(lead)),
      Story.call(Provider.startTurn, { threadId: lead, text: /report C$/ }),
      Story.fail(Provider.startTurn, Provider.startError("session died")),
      Story.advance("2 minutes"),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /report C$/),
      ...ends(lead),
      Story.when(worker(lead)),
    );
  });

  it.effect("brings them after a restart, once", () => {
    const { story, worker } = makeFixture("reports-restart");
    const lead = Thread.ref("restarted-lead");
    return story(
      ...idleLead(lead),
      Story.when(Thread.send(lead, "report A", from("agent-a"))),
      Story.when(Thread.send(lead, "report B", from("agent-b"))),
      Story.reconcile("startup"),
      Story.resumeQueuedRuns(),
      Story.turnStarts(lead, /2 reports arrived together/),
      ...ends(lead),
      Story.reconcile("startup"),
      Story.resumeQueuedRuns(),
      Story.when(worker(lead)),
      Story.projection(lead, (p) => {
        assert.equal(p.runs.filter((run) => run.status === "completed").length, 2);
        assert.deepEqual(texts(p), ["launch checkout", "report A", "report B"]);
      }),
    );
  });

  it.effect("brings them again when the server dies while their turn starts", () => {
    const { story, worker } = makeFixture("reports-crash");
    const lead = Thread.ref("crashed-lead");
    return story(
      ...idleLead(lead),
      Story.when(Thread.send(lead, "report A", from("agent-a"))),
      Story.when(Thread.send(lead, "report B", from("agent-b"))),
      Story.advance("2 minutes"),
      Story.when(worker(lead)),
      Story.call(Provider.startTurn, { threadId: lead, text: /2 reports arrived together/ }),
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.resumeQueuedRuns(),
      Story.turnStarts(lead, /report A[\s\S]*report B/),
      ...ends(lead),
      Story.when(worker(lead)),
      Story.projection(lead, (p) => {
        assert.equal(p.runs.filter((run) => run.status === "queued").length, 0);
        assert.deepEqual(texts(p), ["launch checkout", "report A", "report B"]);
      }),
    );
  });

  it.effect("tries a queue held by a failed turn again, three times", () => {
    const { story, worker } = makeFixture("reports-held");
    const lead = Thread.ref("held-lead");
    const failed = (thread: ThreadId) =>
      Story.emit(
        Provider.turnFailed(thread, {
          class: "provider_error",
          message: "The model is overloaded",
        }),
      );
    return story(
      Story.runningTurn(lead, "launch checkout"),
      Story.when(tagLead(lead)),
      Story.when(Thread.queue(lead, "report A", from("agent-a"))),
      failed(lead),
      Story.projection(lead, (p) => {
        assert.isTrue(p.runs.at(-1)?.queueHeld);
      }),
      Story.when(worker(lead, 2 * MINUTE)),
      Story.advance("2 minutes"),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /report A$/),
      ...ends(lead),
      Story.when(worker(lead)),
    );
  });

  it.effect("finds the failed turn behind many reports on hold", () => {
    const { story, worker } = makeFixture("reports-many-held");
    const lead = Thread.ref("many-lead");
    return story(
      Story.runningTurn(lead, "launch checkout"),
      Story.when(tagLead(lead)),
      ...["A", "B", "C", "D", "E"].map((name) =>
        Story.when(Thread.send(lead, `report ${name}`, from("agent-a"))),
      ),
      Story.emit(
        Provider.turnFailed(lead, { class: "provider_error", message: "The model is overloaded" }),
      ),
      Story.when(worker(lead, 2 * MINUTE)),
      Story.advance("2 minutes"),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /5 reports arrived together/),
      ...ends(lead),
    );
  });

  it.effect("goes on by itself after a failed turn, without the report's text", () => {
    const { story, worker } = makeFixture("reports-goes-on");
    const lead = Thread.ref("going-lead");
    const fails = (message = "The model is overloaded") => [
      Story.advance("1 second"),
      Story.emit(Provider.turnFailed(lead, { class: "provider_error", message })),
    ];
    return story(
      ...idleLead(lead),
      Story.when(Thread.send(lead, "report A", from("agent-a"))),
      Story.advance("2 minutes"),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /report A$/),
      ...fails(),
      Story.when(worker(lead, 2 * MINUTE)),
      Story.advance("2 minutes"),
      Story.when(worker(lead)),
      Story.call(Provider.startTurn, {
        threadId: lead,
        text: /^(?![\s\S]*report A)[\s\S]*Your last turn failed/,
      }),
      // Too early to steer, so the failure puts it on hold until the lead goes on. The wait grows.
      Story.when(Thread.send(lead, "report B", from("agent-b"))),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(lead)),
      ...fails(),
      Story.when(worker(lead, 10 * MINUTE)),
      Story.advance("10 minutes"),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /^(?![\s\S]*report [AB])[\s\S]*Your last turn failed/),
      Story.when(worker(lead)),
      Story.call(Provider.steerTurn, { threadId: lead, text: /report B/ }),
      Story.succeed(Provider.steerTurn),
      ...fails(),
      Story.when(worker(lead, 30 * MINUTE)),
      Story.advance("30 minutes"),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /^(?![\s\S]*report [AB])[\s\S]*Your last turn failed/),
      ...fails(),
      // Then it is the user's.
      Story.when(worker(lead)),
      Story.projection(lead, (p) => {
        assert.equal(texts(p).filter((text) => text === "report A").length, 1);
        assert.equal(p.runs.filter((run) => run.status === "queued").length, 0);
      }),
    );
  });

  it.effect("leaves a turn that was stopped, limited, signed out or the user's own", () => {
    const { story, worker } = makeFixture("reports-stays");
    const stays = (name: string, failure: Parameters<typeof Provider.turnFailed>[1]) => {
      const lead = Thread.ref(name);
      return [
        ...idleLead(lead),
        Story.when(Thread.send(lead, "report A", from("agent-a"))),
        Story.advance("2 minutes"),
        Story.when(worker(lead)),
        Story.turnStarts(lead, /report A$/),
        Story.advance("1 second"),
        Story.emit(Provider.turnFailed(lead, failure)),
        Story.when(worker(lead)),
      ];
    };
    const stopped = Thread.ref("stopped-lead");
    const asked = Thread.ref("asked-lead");
    return story(
      ...stays("limited-lead", { class: "usage_limit", message: "Usage limit reached" }),
      ...stays("signed-out-lead", {
        class: "provider_error",
        message:
          "Claude could not authenticate. Sign in to Claude Code in this provider's settings.",
      }),
      ...stays("unauthorized-lead", {
        class: "provider_error",
        message: "Request failed",
        code: "unauthorized",
      }),

      ...idleLead(stopped),
      Story.when(Thread.send(stopped, "report A", from("agent-a"))),
      Story.advance("2 minutes"),
      Story.when(worker(stopped)),
      Story.turnStarts(stopped, /report A$/),
      Story.when(Thread.interrupt(stopped)),
      Story.call(Provider.interruptTurn, { threadId: stopped }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(
        Provider.turnFailed(stopped, { class: "provider_error", message: "The stream broke" }),
      ),
      Story.when(worker(stopped)),

      ...idleLead(asked),
      Story.when(Thread.send(asked, "how is it going?")),
      Story.turnStarts(asked, /how is it going\?$/),
      Story.emit(
        Provider.turnFailed(asked, { class: "provider_error", message: "The model is overloaded" }),
      ),
      Story.when(worker(asked)),
    );
  });

  /** However a turn with reports ends, each one reached the lead once or still waits in the queue. */
  describe.each([1, 2, 5])("with %i of them", (count) => {
    const names = Array.from({ length: count }, (_, index) => `REPORT_${index + 1}`);
    const once = (name: string) => `(?=[\\s\\S]*${name})(?![\\s\\S]*${name}[\\s\\S]*${name})`;
    const all = new RegExp(`^${names.map(once).join("")}`);
    const none = (text: string) => new RegExp(`^(?![\\s\\S]*REPORT_)[\\s\\S]*${text}`);
    const { story, worker } = makeFixture(`reports-endings-${count}`);
    const waits = (lead: ThreadId, expected: ReadonlyArray<string>) =>
      Story.projection(lead, (p) => {
        const waiting = p.runs.flatMap((run) =>
          run.status === "queued"
            ? p.messages.filter(({ id }) => id === run.userMessageId).map(({ text }) => text)
            : [],
        );
        assert.deepEqual(waiting.toSorted(), [...expected]);
        const reports = texts(p).filter((text) => text.startsWith("REPORT_"));
        assert.deepEqual(reports.toSorted(), names);
      });
    const due = (lead: ThreadId, minutes = 2) => [
      Story.advance(`${minutes} minutes`),
      Story.when(worker(lead)),
    ];
    const arrive = (lead: ThreadId) => [
      ...idleLead(lead),
      ...names.map((name, index) => Story.when(Thread.send(lead, name, from(`agent-${index}`)))),
    ];
    const cannotStart = (lead: ThreadId) => [
      Story.call(Provider.startTurn, { threadId: lead, text: all }),
      Story.advance("1 second"),
      Story.fail(Provider.startTurn, Provider.startError("session died")),
    ];
    const startsWithAll = (lead: ThreadId) => [
      Story.turnStarts(lead, all),
      ...ends(lead),
      Story.when(worker(lead)),
      waits(lead, []),
    ];
    const userGoesFirst = (lead: ThreadId) => [
      Story.when(Thread.send(lead, "how is it going?")),
      Story.turnStarts(lead, none("how is it going")),
      ...ends(lead),
      ...startsWithAll(lead),
    ];

    it.effect("keeps them while the provider refuses to start", () => {
      const lead = Thread.ref("refused-lead");
      return story(
        ...arrive(lead),
        ...due(lead),
        ...[2, 10, 30].flatMap((minutes) => [
          ...cannotStart(lead),
          Story.when(worker(lead, minutes * MINUTE)),
          waits(lead, names),
          ...due(lead, minutes),
        ]),
        ...startsWithAll(lead),
      );
    });

    it.effect(
      "still shows them after the last try, and brings them after the user's message",
      () => {
        const lead = Thread.ref("given-up-lead");
        return story(
          ...arrive(lead),
          ...due(lead),
          ...[2, 10, 30].flatMap((minutes) => [
            ...cannotStart(lead),
            Story.when(worker(lead, minutes * MINUTE)),
            ...due(lead, minutes),
          ]),
          ...cannotStart(lead),
          Story.when(worker(lead)),
          ...due(lead, 60),
          waits(lead, names),
          ...userGoesFirst(lead),
        );
      },
    );

    it.effect("keeps them over a restart after a failed start", () => {
      const lead = Thread.ref("refused-restart-lead");
      return story(
        ...arrive(lead),
        ...due(lead),
        ...cannotStart(lead),
        // The server stops before the worker looked.
        Story.reconcile("startup"),
        Story.when(worker(lead, 2 * MINUTE)),
        waits(lead, names),
        ...due(lead),
        ...startsWithAll(lead),
      );
    });

    it.effect("does not send them again when the turn fails after it took them", () => {
      const lead = Thread.ref("accepted-lead");
      return story(
        ...arrive(lead),
        ...due(lead),
        Story.turnStarts(lead, all),
        Story.advance("1 second"),
        Story.emit(
          Provider.turnFailed(lead, { class: "provider_error", message: "It is overloaded" }),
        ),
        Story.when(worker(lead, 2 * MINUTE)),
        waits(lead, []),
        ...due(lead),
        Story.turnStarts(lead, none("Your last turn failed")),
        ...ends(lead),
        Story.when(worker(lead)),
        waits(lead, []),
      );
    });

    it.effect("does not send them again when the user stops the turn after it took them", () => {
      const lead = Thread.ref("stopped-later-lead");
      return story(
        ...arrive(lead),
        ...due(lead),
        Story.turnStarts(lead, all),
        Story.when(Thread.stop(lead)),
        Story.turnInterrupts(lead),
        ...due(lead, 60),
        waits(lead, []),
      );
    });

    it.effect("keeps them when the user stops the turn before it took them", () => {
      const lead = Thread.ref("stopped-early-lead");
      const restarted = Thread.ref("stopped-restarted-lead");
      const stopped = (thread: ThreadId) => [
        ...arrive(thread),
        ...due(thread),
        Story.call(Provider.startTurn, { threadId: thread, text: all }),
        Story.when(Thread.stop(thread)),
      ];
      return story(
        ...stopped(lead),
        Story.when(worker(lead)),
        ...due(lead, 60),
        waits(lead, names),
        ...userGoesFirst(lead),

        ...stopped(restarted),
        // The server stops before the worker looked.
        Story.reconcile("startup"),
        Story.resumeQueuedRuns(),
        ...due(restarted, 60),
        waits(restarted, names),
        ...userGoesFirst(restarted),
      );
    });

    it.effect("keeps them when the provider took the prompt and then dropped it", () => {
      const lead = Thread.ref("dropped-lead");
      return story(
        ...arrive(lead),
        ...due(lead),
        Story.turnStarts(lead, all),
        Story.advance("1 second"),
        Story.emit(
          Provider.turnFailed(lead, {
            class: "provider_error",
            message: "It is overloaded",
            promptDropped: true,
          }),
        ),
        Story.when(worker(lead, 2 * MINUTE)),
        waits(lead, names),
        ...due(lead),
        ...startsWithAll(lead),
      );
    });

    it.effect("brings them once over a restart before the turn starts", () => {
      const lead = Thread.ref("restart-before-lead");
      return story(
        ...arrive(lead),
        Story.reconcile("startup"),
        Story.resumeQueuedRuns(),
        ...startsWithAll(lead),
      );
    });

    it.effect("brings them once over a restart while the turn starts", () => {
      const lead = Thread.ref("restart-during-lead");
      return story(
        ...arrive(lead),
        ...due(lead),
        Story.call(Provider.startTurn, { threadId: lead, text: all }),
        Story.reconcile("startup", { abortInFlightCalls: true }),
        Story.resumeQueuedRuns(),
        ...startsWithAll(lead),
      );
    });

    it.effect("brings them once over a restart after the turn took them", () => {
      const lead = Thread.ref("restart-after-lead");
      return story(
        ...arrive(lead),
        ...due(lead),
        Story.turnStarts(lead, all),
        Story.reconcile("startup"),
        Story.resumeQueuedRuns(),
        Story.turnStarts(lead, none("")),
        ...ends(lead),
        Story.when(worker(lead)),
        waits(lead, []),
      );
    });
  });

  // One child result, and plain reports before or after it, so it begins the turn or joins it.
  describe.each(["first", "last"])("a child's result that came %s", (place) => {
    const { story, worker } = makeFixture(`reports-child-${place}`);
    const all = /^(?=[\s\S]*SHIPPING_DONE)(?=[\s\S]*report A)(?=[\s\S]*report B)/;
    const none = /^(?![\s\S]*(SHIPPING_DONE|report [AB]))/;
    const arrive = (lead: ThreadId, child: ThreadId) => {
      const result = [
        Story.emit(Provider.assistantMessage(child, "SHIPPING_DONE")),
        Story.emit(Provider.turnCompleted(child)),
      ];
      const reports = ["A", "B"].map((name) =>
        Story.when(Thread.send(lead, `report ${name}`, from(`agent-${name}`))),
      );
      return [
        Story.runningTurn(lead, "launch checkout"),
        Story.when(tagLead(lead)),
        Story.when(Thread.delegate(lead, "free shipping", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /free shipping/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.advance("1 second"),
        ...(place === "first" ? [...result, ...reports] : [...reports, ...result]),
        Story.advance("2 minutes"),
        Story.when(worker(lead)),
      ];
    };
    const delivered = (lead: ThreadId) => [
      Story.turnStarts(lead, all),
      ...ends(lead),
      Story.when(worker(lead)),
      Story.projection(lead, (p) => {
        assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
        assert.equal(p.runs.filter((run) => run.status === "queued").length, 0);
      }),
    ];

    it.effect("is kept with them while the provider refuses to start", () => {
      const lead = Thread.ref("child-refused-lead");
      return story(
        ...arrive(lead, Thread.ref("child-refused")),
        ...[2, 10, 30].flatMap((minutes) => [
          Story.call(Provider.startTurn, { threadId: lead, text: all }),
          Story.fail(Provider.startTurn, Provider.startError("session died")),
          Story.advance("30 seconds"),
          Story.when(worker(lead, minutes * MINUTE - 30_000)),
          Story.advance(`${minutes} minutes`),
          Story.when(worker(lead)),
        ]),
        ...delivered(lead),
      );
    });

    it.effect("is kept with them when the prompt is dropped", () => {
      const lead = Thread.ref("child-dropped-lead");
      return story(
        ...arrive(lead, Thread.ref("child-dropped")),
        Story.turnStarts(lead, all),
        Story.emit(
          Provider.turnFailed(lead, {
            class: "provider_error",
            message: "It is overloaded",
            promptDropped: true,
          }),
        ),
        Story.advance("30 seconds"),
        Story.when(worker(lead, 2 * MINUTE - 30_000)),
        Story.advance("2 minutes"),
        Story.when(worker(lead)),
        ...delivered(lead),
      );
    });

    it.effect("is kept with them when the user stops the start", () => {
      const lead = Thread.ref("child-stopped-lead");
      return story(
        ...arrive(lead, Thread.ref("child-stopped")),
        Story.call(Provider.startTurn, { threadId: lead, text: all }),
        Story.when(Thread.stop(lead)),
        Story.when(worker(lead)),
        Story.advance("60 minutes"),
        Story.when(worker(lead)),
        Story.when(Thread.send(lead, "how is it going?")),
        Story.turnStarts(lead, none),
        ...ends(lead),
        Story.turnStarts(lead, all),
        ...ends(lead),
        Story.when(worker(lead)),
        Story.projection(lead, (p) => {
          assert.equal(p.runs.filter((run) => run.status === "queued").length, 0);
        }),
      );
    });
  });

  it.effect("keeps children's results that still wait when the user stops the lead", () => {
    const { story, worker } = makeFixture("reports-children-waiting");
    const lead = Thread.ref("stopped-waiting-lead");
    const children = [1, 2].map((n) => Thread.ref(`waiting-child-${n}`));
    const all =
      /^(?=[\s\S]*RESULT_1)(?=[\s\S]*RESULT_2)(?=[\s\S]*report A)(?![\s\S]*RESULT_1[\s\S]*RESULT_1)(?![\s\S]*RESULT_2[\s\S]*RESULT_2)/;
    return story(
      Story.runningTurn(lead, "launch checkout"),
      Story.when(tagLead(lead)),
      ...children.flatMap((child, index) => [
        Story.when(Thread.delegate(lead, `task ${index}`, { as: child, completionWake: "always" })),
        Story.turnStarts(child, new RegExp(`task ${index}`)),
      ]),
      Story.emit(Provider.turnCompleted(lead)),
      Story.advance("1 second"),
      Story.when(Thread.send(lead, "a big question")),
      Story.turnStarts(lead, /a big question$/),
      ...children.flatMap((child, index) => [
        Story.emit(Provider.assistantMessage(child, `RESULT_${index + 1}`)),
        Story.emit(Provider.turnCompleted(child)),
      ]),
      Story.when(Thread.send(lead, "report A", from("agent-a"))),
      Story.when(Thread.stop(lead)),
      Story.turnInterrupts(lead),
      Story.when(worker(lead)),
      Story.advance("60 minutes"),
      Story.when(worker(lead)),
      Story.projection(lead, (p) => {
        const waiting = p.runs.filter((run) => run.status === "queued");
        assert.isTrue(waiting.length > 1 && waiting.every((run) => run.queueHeld === true));
      }),
      Story.when(Thread.send(lead, "how is it going?")),
      Story.turnStarts(lead, /^(?![\s\S]*RESULT_)[\s\S]*how is it going/),
      ...ends(lead),
      Story.turnStarts(lead, all),
      ...ends(lead),
      Story.when(worker(lead)),
    );
  });

  it.effect("brings children's results alone, however often the start fails or is stopped", () => {
    const { story, worker } = makeFixture("reports-children");
    const both =
      /^(?=[\s\S]*RESULT_1)(?=[\s\S]*RESULT_2)(?![\s\S]*RESULT_1[\s\S]*RESULT_1)(?![\s\S]*RESULT_2[\s\S]*RESULT_2)/;
    const arrive = (lead: ThreadId) => {
      const children = [1, 2].map((n) => Thread.ref(`${lead}-child-${n}`));
      return [
        Story.runningTurn(lead, "launch checkout"),
        Story.when(tagLead(lead)),
        ...children.flatMap((child, index) => [
          Story.when(
            Thread.delegate(lead, `task ${index}`, { as: child, completionWake: "always" }),
          ),
          Story.turnStarts(child, new RegExp(`task ${index}`)),
        ]),
        Story.emit(Provider.turnCompleted(lead)),
        Story.advance("1 second"),
        ...children.flatMap((child, index) => [
          Story.emit(Provider.assistantMessage(child, `RESULT_${index + 1}`)),
          Story.emit(Provider.turnCompleted(child)),
        ]),
        Story.advance("2 minutes"),
        Story.when(worker(lead)),
      ];
    };
    const refused = Thread.ref("children-refused");
    const stopped = Thread.ref("children-stopped");
    return story(
      ...arrive(refused),
      ...[2, 10, 30].flatMap((minutes) => [
        Story.call(Provider.startTurn, { threadId: refused, text: both }),
        Story.fail(Provider.startTurn, Provider.startError("session died")),
        Story.advance("30 seconds"),
        Story.when(worker(refused, minutes * MINUTE - 30_000)),
        Story.advance(`${minutes} minutes`),
        Story.when(worker(refused)),
      ]),
      Story.turnStarts(refused, both),
      ...ends(refused),
      Story.when(worker(refused)),

      ...arrive(stopped),
      Story.call(Provider.startTurn, { threadId: stopped, text: both }),
      Story.when(Thread.stop(stopped)),
      Story.when(worker(stopped)),
      Story.when(Thread.send(stopped, "how is it going?")),
      Story.turnStarts(stopped, /^(?![\s\S]*RESULT_)[\s\S]*how is it going/),
      ...ends(stopped),
      Story.turnStarts(stopped, both),
      ...ends(stopped),
      Story.when(worker(stopped)),
    );
  });

  it.effect("shows the lead as it was while reports only wait", () => {
    const { story, worker, shell } = makeFixture("reports-state");
    const lead = Thread.ref("shown-lead");
    return story(
      ...idleLead(lead),
      Story.when(shell(lead, "completed")),
      Story.when(Thread.send(lead, "report A", from("agent-a"))),
      Story.when(
        Thread.send(lead, "hourly check", { scheduledTaskId: ScheduledTaskId.make("hourly") }),
      ),
      Story.runs(lead, ["completed", "queued", "queued"]),
      Story.when(shell(lead, "completed")),
      Story.advance("2 minutes"),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /2 reports arrived together/),
      ...ends(lead),
      Story.when(Thread.send(lead, "how is it going?")),
      Story.turnStarts(lead, /how is it going\?$/),
      Story.when(Thread.send(lead, "report B", from("agent-b"))),
      Story.when(shell(lead, "running")),
      ...ends(lead),
      Story.turnStarts(lead, /report B$/),
      ...ends(lead),
    );
  });

  it.effect("changes nothing for a normal thread, or when switched off", () => {
    const { story, worker } = makeFixture("reports-off");
    const normal = Thread.ref("normal-thread");
    const lead = Thread.ref("switched-off-lead");
    return story(
      Story.runningTurn(normal, "launch checkout"),
      Story.emit(Provider.turnCompleted(normal)),
      Story.when(Thread.send(normal, "report A", from("agent-a"))),
      Story.turnStarts(normal, /^(?!.*arrived together)[\s\S]*report A$/),
      Story.when(worker(normal)),
      ...ends(normal),

      ...idleLead(lead),
      Story.when(
        noop(
          lead,
          "lead_grouped_reports=false",
          Effect.sync(() => {
            vi.stubEnv("T3CODE_FEATURE_FLAGS", "lead_grouped_reports=false");
          }),
        ),
      ),
      Story.when(Thread.send(lead, "report A", from("agent-a"))),
      Story.turnStarts(lead, /report A$/),
      Story.when(Thread.queue(lead, "report B", queued("agent-b"))),
      Story.when(Thread.queue(lead, "report C", queued("agent-b"))),
      ...ends(lead),
      Story.turnStarts(lead, /^(?![\s\S]*arrived together)[\s\S]*report B$/),
      ...ends(lead),
      Story.turnStarts(lead, /report C$/),
      ...ends(lead),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
  });
});
