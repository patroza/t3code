import { assert, describe, it } from "@effect/vitest";
import { MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { LEAD_THREAD_TAG } from "@t3tools/shared/leadThreads";
import { snoozeTellMessageId } from "@t3tools/shared/questionSnooze";
import * as Effect from "effect/Effect";

import * as LeadReportsWorker from "../src/orchestration-v2/LeadReportsWorkerFork.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import type { CommandBuilder } from "../testkit/story/ThreadCommands.ts";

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

const NOTICE = "the user postponed your question";

/** What QuestionSnoozeTellFork sends. */
const snoozeNotice = (threadId: ThreadId): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: "snooze notice",
  threadId,
  build: (ctx, tid) =>
    Effect.succeed({
      type: "message.dispatch",
      commandId: ctx.nextCommandId("snooze-tell"),
      threadId: tid,
      messageId: MessageId.make(snoozeTellMessageId("card")),
      text: NOTICE,
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      dispatchMode: { type: "queue_after_active" },
    }),
});

const MINUTE = 60_000;

const makeFixture = (
  name: string,
  options: { continueThreadsAfterServerUpdate?: boolean; reportsSteerAcceptance?: true } = {},
) => {
  let projections: ProjectionStore.ProjectionStoreV2["Service"] | undefined;
  return {
    story: Story.make({
      name,
      continueThreadsAfterServerUpdate: options.continueThreadsAfterServerUpdate ?? true,
      providers: {
        codex: {
          idleTimeoutMs: 24 * 60 * MINUTE,
          ...(options.reportsSteerAcceptance ? { reportsSteerAcceptance: true } : {}),
        },
      },
      wrapProjectionStore: (store) => {
        projections = store;
        return store;
      },
    }),
    leadReportsWorker: (threadId: ThreadId): CommandBuilder => ({
      _tag: "CommandBuilder",
      label: "lead reports worker step",
      threadId,
      build: Effect.fnUntraced(function* (ctx, tid) {
        const { step } = yield* LeadReportsWorker.make.pipe(
          Effect.provideService(Orchestrator.OrchestratorV2, ctx.orchestrator),
          Effect.provideService(ProjectionStore.ProjectionStoreV2, projections!),
        );
        yield* step(tid).pipe(Effect.orDie);
        return {
          type: "thread.auto-settle.set",
          commandId: ctx.nextCommandId("noop"),
          threadId: tid,
          enabled: true,
        };
      }),
    }),
    releaseRestartHolds: (threadId: ThreadId): CommandBuilder => ({
      _tag: "CommandBuilder",
      label: "restart queue release",
      threadId,
      build: Effect.fnUntraced(function* (ctx, tid) {
        yield* ctx.orchestrator.releaseRestartHeldRuns(tid).pipe(Effect.orDie);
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

describe("Fork: Restart Queue Release", () => {
  it.effect(
    "releases a lead user message cut before providerTurn and never lets a child report pass it",
    () => {
      const fixture = makeFixture("restart-queue-unaccepted-lead");
      const lead = Thread.ref("lead");
      const child = Thread.ref("child");
      return fixture.story(
        Story.runningTurn(lead, "initial turn"),
        Story.when(tagLead(lead)),
        Story.when(Thread.delegate(lead, "child job", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /child job/),
        Story.emit(Provider.turnCompleted(lead)),

        // User sends while lead is idle; startTurn succeeds before providerTurn arrives.
        Story.when(Thread.send(lead, "user follow-up")),
        Story.call(Provider.startTurn, { threadId: lead, text: /user follow-up/ }),
        Story.succeed(Provider.startTurn),

        // Restart cuts the unaccepted run before providerTurn arrived, while child continues.
        Story.reconcile("startup"),
        Story.projection(lead, (p) => {
          const userRun = p.runs.find(
            (run) => p.messages.find((m) => m.id === run.userMessageId)?.text === "user follow-up",
          );
          assert.equal(userRun?.status, "queued");
          assert.isTrue(userRun?.queueHeld);
          assert.isTrue(userRun?.queueHeldByRestart);
        }),

        // Child finishes and delivers its report to the lead before the release worker runs.
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(child)),

        // Even after IDLE_WAIT_MS, lead reports worker must NOT pass the restart-held user message.
        Story.advance("2 minutes"),
        Story.when(fixture.leadReportsWorker(lead)),
        Story.projection(lead, (p) => {
          const userRun = p.runs.find(
            (run) => p.messages.find((m) => m.id === run.userMessageId)?.text === "user follow-up",
          );
          assert.equal(userRun?.status, "queued");
          assert.isTrue(userRun?.queueHeldByRestart);
        }),

        // Restart queue release runs: user message goes FIRST, then the child report follows.
        Story.when(fixture.releaseRestartHolds(lead)),
        Story.turnStarts(lead, /user follow-up/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.turnStarts(lead, /child/),
        Story.emit(Provider.turnCompleted(lead)),
      );
    },
  );

  it.effect(
    "continues a cut turn first, then drains multiple user messages in order on a normal thread",
    () => {
      const fixture = makeFixture("restart-queue-normal-order");
      const t1 = Thread.ref("normal");
      return fixture.story(
        Story.runningTurn(t1, "active work"),
        Story.when(Thread.queue(t1, "first follow-up"), Thread.queue(t1, "second follow-up")),

        Story.reconcile("startup"),
        // Cut turn continues first; releasing while continuation runs is a no-op.
        Story.turnStarts(t1),
        Story.when(fixture.releaseRestartHolds(t1)),
        Story.emit(Provider.turnCompleted(t1)),

        // Continuation completed cleanly -> release drains queued messages in order, once each.
        Story.when(fixture.releaseRestartHolds(t1)),
        Story.turnStarts(t1, "first follow-up"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "second follow-up"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["cancelled", "completed", "completed", "completed"]),
      );
    },
  );

  it.effect.each(["lead", "normal thread"])(
    "a %s still gets the notice of a snoozed question that a restart cut off, before any report",
    (kind) => {
      const fixture = makeFixture(`restart-queue-snooze-${kind}`);
      const thread = Thread.ref("snoozed");
      return fixture.story(
        Story.runningTurn(thread, "initial turn"),
        ...(kind === "lead" ? [Story.when(tagLead(thread))] : []),
        Story.emit(Provider.turnCompleted(thread)),

        Story.when(snoozeNotice(thread)),
        Story.call(Provider.startTurn, { threadId: thread, text: /postponed/ }),
        Story.succeed(Provider.startTurn),
        Story.reconcile("startup"),

        ...(kind === "lead"
          ? [
              Story.when(
                Thread.send(thread, "a report", { createdBy: "agent", creationSource: "mcp" }),
              ),
              Story.advance("2 minutes"),
              Story.when(fixture.leadReportsWorker(thread)),
            ]
          : []),
        Story.projection(thread, (p) => {
          const run = p.runs.find(
            ({ userMessageId }) => userMessageId === snoozeTellMessageId("card"),
          );
          assert.equal(run?.status, "queued");
          assert.isTrue(run?.queueHeldByRestart);
        }),

        Story.when(fixture.releaseRestartHolds(thread)),
        Story.turnStarts(thread, /postponed/),
        Story.emit(Provider.turnCompleted(thread)),
        ...(kind === "lead"
          ? [Story.turnStarts(thread, /a report/), Story.emit(Provider.turnCompleted(thread))]
          : []),
      );
    },
  );

  it.effect("settling does not throw away the notice of a snoozed question", () => {
    const fixture = makeFixture("restart-queue-snooze-settle");
    const thread = Thread.ref("snoozed");
    return fixture.story(
      Story.runningTurn(thread, "initial turn"),
      Story.when(snoozeNotice(thread)),
      Story.when(Thread.stop(thread)),
      Story.call(Provider.interruptTurn, { threadId: thread }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(thread)),
      Story.when(Thread.settle(thread)),
      Story.rejected("OrchestratorDispatchError", /has a queued message/),
    );
  });

  it.effect("survives a double restart and delivers queued messages once in order", () => {
    const fixture = makeFixture("restart-queue-double-restart");
    const t1 = Thread.ref("double-restart");
    return fixture.story(
      Story.runningTurn(t1, "long task"),
      Story.when(Thread.queue(t1, "queued one"), Thread.queue(t1, "queued two")),

      // First restart starts continuation #1 and tags queued runs.
      Story.reconcile("startup"),
      Story.turnStarts(t1),

      // Second restart cuts continuation #1; restart-hold tag must survive.
      Story.advance("1 second"),
      Story.reconcile("startup"),
      Story.turnStarts(t1),
      Story.emit(Provider.turnCompleted(t1)),

      // Release after continuation #2 completes drains both in order.
      Story.when(fixture.releaseRestartHolds(t1)),
      Story.turnStarts(t1, "queued one"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "queued two"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["cancelled", "cancelled", "completed", "completed", "completed"]),
    );
  });

  it.effect("releases a message arriving during shutdown after restart", () => {
    const fixture = makeFixture("restart-queue-during-shutdown");
    const t1 = Thread.ref("shutdown-send");
    return fixture.story(
      Story.runningTurn(t1, "initial"),
      Story.emit(Provider.turnCompleted(t1)),

      // User sends while idle right before shutdown; reconcile("shutdown") + reconcile("startup") run.
      Story.when(Thread.send(t1, "sent during shutdown")),
      Story.call(Provider.startTurn, { threadId: t1, text: "sent during shutdown" }),
      Story.succeed(Provider.startTurn),
      Story.reconcile("shutdown"),
      Story.advance("1 second"),
      Story.reconcile("startup"),

      Story.when(fixture.releaseRestartHolds(t1)),
      Story.turnStarts(t1, "sent during shutdown"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed"]),
    );
  });

  it.effect("keeps a message held after the user stopped the turn before restart", () => {
    const fixture = makeFixture("restart-queue-stop-before");
    const t1 = Thread.ref("stop-before");
    return fixture.story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "queued after stop")),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.runs(t1, ["interrupted", "queued:held"]),

      Story.reconcile("startup"),
      Story.when(fixture.releaseRestartHolds(t1)),
      Story.runs(t1, ["interrupted", "queued:held"]),
      Story.projection(t1, (p) => {
        const held = p.runs.find((run) => run.status === "queued");
        assert.isTrue(held?.queueHeld);
        assert.isUndefined(held?.queueHeldByRestart);
      }),
    );
  });

  it.effect("lets a user Stop after the restart win over the restart-hold tag", () => {
    const fixture = makeFixture("restart-queue-stop-after");
    const t1 = Thread.ref("stop-after");
    return fixture.story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "queued")),

      Story.reconcile("startup"),
      Story.turnStarts(t1),

      // User stops the continuation turn -> must clear queueHeldByRestart and stay held.
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),

      Story.when(fixture.releaseRestartHolds(t1)),
      Story.runs(t1, ["cancelled", "queued:held", "interrupted"]),
      Story.projection(t1, (p) => {
        const held = p.runs.find((run) => run.status === "queued");
        assert.isTrue(held?.queueHeld);
        assert.isUndefined(held?.queueHeldByRestart);
      }),
    );
  });

  it.effect("does not push the queue through if the continued run fails", () => {
    const fixture = makeFixture("restart-queue-continuation-fails");
    const t1 = Thread.ref("cont-fails");
    return fixture.story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "queued")),

      Story.reconcile("startup"),
      Story.turnStarts(t1),
      Story.emit(Provider.turnFailed(t1, { message: "provider error", class: "provider_error" })),

      Story.when(fixture.releaseRestartHolds(t1)),
      Story.runs(t1, ["cancelled", "queued:held", "failed"]),
      Story.projection(t1, (p) => {
        const held = p.runs.find((run) => run.status === "queued");
        assert.isTrue(held?.queueHeld);
      }),
    );
  });

  it.effect("leaves old held rows without queueHeldByRestart untouched", () => {
    const fixture = makeFixture("restart-queue-legacy-held", {
      continueThreadsAfterServerUpdate: false,
    });
    const t1 = Thread.ref("legacy-held");
    return fixture.story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "legacy")),
      Story.emit(
        Provider.turnFailed(t1, { message: "failed before upgrade", class: "provider_error" }),
      ),
      Story.runs(t1, ["failed", "queued:held"]),

      Story.reconcile("startup"),
      Story.when(fixture.releaseRestartHolds(t1)),
      Story.runs(t1, ["failed", "queued:held"]),
      Story.projection(t1, (p) => {
        const held = p.runs.find((run) => run.status === "queued");
        assert.isTrue(held?.queueHeld);
        assert.isUndefined(held?.queueHeldByRestart);
      }),
    );
  });

  it.effect(
    "does not deadlock lead reports after a failed continuation, then releases the restart-held user message once a later turn completes",
    () => {
      const fixture = makeFixture("restart-queue-finding-1-failed-lead");
      const lead = Thread.ref("lead-fail");
      return fixture.story(
        Story.runningTurn(lead, "initial"),
        Story.when(tagLead(lead)),
        Story.when(Thread.queue(lead, "user follow-up")),

        Story.reconcile("startup"),
        Story.turnStarts(lead),
        Story.emit(
          Provider.turnFailed(lead, { message: "transient 502", class: "provider_error" }),
        ),

        // Release must not push the user message into the failed thread, yet keeps queueHeldByRestart.
        Story.when(fixture.releaseRestartHolds(lead)),
        Story.projection(lead, (p) => {
          const userRun = p.runs.find(
            (run) => p.messages.find((m) => m.id === run.userMessageId)?.text === "user follow-up",
          );
          assert.equal(userRun?.status, "queued");
          assert.isTrue(userRun?.queueHeld);
          assert.isTrue(userRun?.queueHeldByRestart);
        }),

        // An untried report arrives after the failure: lead reports worker must NOT deadlock.
        Story.advance("1 second"),
        Story.when(
          Thread.send(lead, "fresh report", {
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
        // Lead reports worker is NOT deadlocked: its retry proceeds, and once that turn completes
        // cleanly, the restart-held user message goes out before the later report.
        Story.advance("2 minutes"),
        Story.when(fixture.leadReportsWorker(lead)),
        Story.turnStarts(lead, /last turn failed/),
        Story.emit(Provider.turnCompleted(lead)),

        Story.turnStarts(lead, /user follow-up/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.turnStarts(lead, /fresh report/),
        Story.emit(Provider.turnCompleted(lead)),
      );
    },
  );

  it.effect(
    "does not push the queue through after a failed continuation even when 5 or more runs are queued",
    () => {
      const fixture = makeFixture("restart-queue-finding-2-five-queued");
      const t1 = Thread.ref("five-queued");
      return fixture.story(
        Story.runningTurn(t1, "active"),
        Story.when(Thread.queue(t1, "queued-1")),

        Story.reconcile("startup"),
        Story.turnStarts(t1),

        // Queue 5 more runs while the continuation is running (6 queued total).
        Story.when(
          Thread.queue(t1, "queued-2", { createdBy: "agent", creationSource: "mcp" }),
          Thread.queue(t1, "queued-3", { createdBy: "agent", creationSource: "mcp" }),
          Thread.queue(t1, "queued-4", { createdBy: "agent", creationSource: "mcp" }),
          Thread.queue(t1, "queued-5", { createdBy: "agent", creationSource: "mcp" }),
          Thread.queue(t1, "queued-6", { createdBy: "agent", creationSource: "mcp" }),
        ),

        Story.emit(Provider.turnFailed(t1, { message: "provider error", class: "provider_error" })),

        Story.when(fixture.releaseRestartHolds(t1)),
        Story.projection(t1, (p) => {
          const started = p.runs.filter(
            (run) => run.status === "starting" || run.status === "running",
          );
          assert.lengthOf(started, 0);
          const q1 = p.runs.find(
            (run) => p.messages.find((m) => m.id === run.userMessageId)?.text === "queued-1",
          );
          assert.equal(q1?.status, "queued");
          assert.isTrue(q1?.queueHeld);
        }),
      );
    },
  );

  it.effect(
    "does not let later reports steer into a running continuation ahead of a restart-held message",
    () => {
      const fixture = makeFixture("restart-queue-finding-4-steer-order");
      const lead = Thread.ref("lead-steer");
      return fixture.story(
        Story.runningTurn(lead, "initial"),
        Story.when(tagLead(lead)),
        Story.when(Thread.queue(lead, "earlier user message")),

        Story.reconcile("startup"),
        Story.turnStarts(lead),

        // A later report arrives while the continuation is running: must WAIT, not steer ahead.
        Story.when(
          Thread.send(lead, "later report", {
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
        Story.projection(lead, (p) => {
          const later = p.runs.find(
            (run) => p.messages.find((m) => m.id === run.userMessageId)?.text === "later report",
          );
          assert.equal(later?.status, "queued");
        }),

        // Continuation finishes -> release runs earlier user message FIRST, then later report.
        Story.emit(Provider.turnCompleted(lead)),
        Story.when(fixture.releaseRestartHolds(lead)),
        Story.turnStarts(lead, /earlier user message/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.turnStarts(lead, /later report/),
        Story.emit(Provider.turnCompleted(lead)),
      );
    },
  );

  it.effect(
    "releases an unread steer requeued after a restart cut its run (steerFollowUpOfRunId)",
    () => {
      const fixture = makeFixture("restart-queue-finding-4-steer-followup", {
        continueThreadsAfterServerUpdate: false,
        reportsSteerAcceptance: true,
      });
      const t1 = Thread.ref("steer-followup");
      return fixture.story(
        Story.runningTurn(t1, "active"),
        // Send a steer that the provider never acknowledges before the server restarts.
        Story.when(
          Thread.send(t1, "agent follow-up", {
            createdBy: "agent",
            creationSource: "mcp",
            deliveryIntent: "steer",
          }),
        ),
        Story.call(Provider.steerTurn, { threadId: t1 }),

        // Restart cuts the active run while the steer is still unread -> resumeQueuedRuns requeues
        // it via steerFollowUpOfRunId with queueHeldByRestart, and release starts it.
        Story.reconcile("startup", { abortInFlightCalls: true }),
        Story.resumeQueuedRuns(),
        Story.when(fixture.releaseRestartHolds(t1)),
        Story.turnStarts(t1, /agent follow-up/),
        Story.emit(Provider.turnCompleted(t1)),
      );
    },
  );

  it.effect(
    "caps automatic resends of an unaccepted send at 3 and converts the 4th to an ordinary hold",
    () => {
      const fixture = makeFixture("restart-queue-finding-7-max-resends", {
        continueThreadsAfterServerUpdate: false,
      });
      const t1 = Thread.ref("max-resends");
      return fixture.story(
        Story.runningTurn(t1, "initial"),
        Story.emit(Provider.turnCompleted(t1)),

        // User sends a follow-up that keeps getting cut before providerTurn arrives.
        Story.when(Thread.send(t1, "crash-prone")),
        Story.call(Provider.startTurn, { threadId: t1, text: "crash-prone" }),
        Story.succeed(Provider.startTurn),

        // 3 automatic resends succeed in re-starting.
        Story.reconcile("startup"),
        Story.when(fixture.releaseRestartHolds(t1)),
        Story.call(Provider.startTurn, { threadId: t1, text: "crash-prone" }),
        Story.succeed(Provider.startTurn),

        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.when(fixture.releaseRestartHolds(t1)),
        Story.call(Provider.startTurn, { threadId: t1, text: "crash-prone" }),
        Story.succeed(Provider.startTurn),

        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.when(fixture.releaseRestartHolds(t1)),
        Story.call(Provider.startTurn, { threadId: t1, text: "crash-prone" }),
        Story.succeed(Provider.startTurn),

        // 4th rewind exceeds MAX_RESTART_RESENDS: becomes an ordinary hold (no queueHeldByRestart).
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.when(fixture.releaseRestartHolds(t1)),
        Story.projection(t1, (p) => {
          const run = p.runs.find(
            (r) => p.messages.find((m) => m.id === r.userMessageId)?.text === "crash-prone",
          );
          assert.equal(run?.status, "queued");
          assert.isTrue(run?.queueHeld);
          assert.isUndefined(run?.queueHeldByRestart);
        }),
      );
    },
  );
});
