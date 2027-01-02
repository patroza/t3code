import { assert, describe, it } from "@effect/vitest";
import {
  IsoDateTime,
  MessageId,
  ScheduledTaskId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { breakOf, LEAD_THREAD_TAG, ledByTag } from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import * as LeadThreadReturn from "../src/orchestration-v2/LeadThreadReturnFork.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import { projectionOf } from "../testkit/story/ThreadCommands.ts";
import { limitRecoveryCommand } from "../src/orchestration-v2/usageLimitRecovery.ts";
import type { CommandBuilder } from "../testkit/story/ThreadCommands.ts";

const tag = (threadId: ThreadId, name: string): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: `tag ${name}`,
  threadId,
  build: (ctx, tid) =>
    Effect.succeed({
      type: "thread.tag.set",
      commandId: ctx.nextCommandId("tag"),
      threadId: tid,
      tag: name,
      tagged: true,
    }),
});

/** The worker's part after the two minutes a report waits for others; see LeadReports.story.ts. */
const reportsAreDue = (threadId: ThreadId): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: "waiting reports are due",
  threadId,
  build: Effect.fnUntraced(function* (ctx, tid) {
    yield* ctx.orchestrator.startQueuedRuns(tid).pipe(Effect.orDie);
    return {
      type: "thread.auto-settle.set",
      commandId: ctx.nextCommandId("noop"),
      threadId: tid,
      enabled: true,
    };
  }),
});

/** What the recovery worker does when it finds the limited thread. */
const armResume = (threadId: ThreadId): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: "arm resume at reset",
  threadId,
  build: Effect.fnUntraced(function* (ctx, tid) {
    const shell = ProjectionStore.threadShellFromProjection(
      yield* projectionOf(ctx.orchestrator, tid),
    );
    const command = limitRecoveryCommand(shell, true, DateTime.toEpochMillis(yield* DateTime.now));
    assert.isNotNull(command);
    assert.equal(command.type, "thread.metadata.update");
    return command;
  }),
});

const sendToUser = (threadId: ThreadId, text: string) => {
  const base = Provider.assistantMessage(threadId, text);
  return {
    ...base,
    label: `send_to_user ${text}`,
    build: Effect.fnUntraced(function* (...args: Parameters<typeof base.build>) {
      const [turn] = args;
      const now = yield* DateTime.now;
      const id = TurnItemId.make(`item:sent:${text}`);
      return {
        events: [
          {
            type: "turn_item.updated" as const,
            driver: turn.driver,
            turnItem: {
              id,
              threadId: turn.threadId,
              runId: turn.runId,
              nodeId: turn.rootNodeId,
              providerThreadId: turn.providerThreadId,
              providerTurnId: turn.providerTurnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: turn.runOrdinal * 100 + 50,
              type: "dynamic_tool" as const,
              toolName: "mcp__t3-code__send_to_user",
              input: { message: text },
              output: { sentMessage: text },
              status: "completed" as const,
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
        ingested: (event: { readonly type: string }) => event.type === "turn-item.updated",
      };
    }),
  };
};

/** Stories run no background workers, so this step does what the worker does with each event. */
const makeReactions = () => {
  let projections: ProjectionStore.ProjectionStoreV2["Service"] | undefined;
  let after = 0;
  return {
    wrapProjectionStore: (store: ProjectionStore.ProjectionStoreV2["Service"]) => {
      projections = store;
      return store;
    },
    /** Whether the settlement sweep would look at the thread at all. */
    maySettleItself: (threadId: ThreadId, expected: boolean): CommandBuilder => ({
      _tag: "CommandBuilder",
      label: `may settle itself: ${expected}`,
      threadId,
      build: Effect.fnUntraced(function* (ctx, tid) {
        const candidates = yield* projections!.getSettlementCandidates().pipe(Effect.orDie);
        assert.equal(
          candidates.some(({ id }) => id === tid),
          expected,
        );
        return {
          type: "thread.auto-settle.set",
          commandId: ctx.nextCommandId("noop"),
          threadId: tid,
          enabled: true,
        };
      }),
    }),
    react: (threadId: ThreadId): CommandBuilder => ({
      _tag: "CommandBuilder",
      label: "lead return worker catches up",
      threadId,
      build: Effect.fnUntraced(function* (ctx, tid) {
        const { handle } = yield* LeadThreadReturn.make.pipe(
          Effect.provideService(Orchestrator.OrchestratorV2, ctx.orchestrator),
          Effect.provideService(ProjectionStore.ProjectionStoreV2, projections!),
        );
        const last = yield* ctx.orchestrator.getThreadEventSequence(tid).pipe(Effect.orDie);
        yield* ctx.orchestrator
          .streamStoredEventsFrom({ afterSequence: after, throughSequence: last })
          .pipe(
            Stream.runForEach((stored) => handle(stored.event)),
            Effect.orDie,
          );
        after = last;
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

describe("lead threads", () => {
  const settled = (threadId: ThreadId, expected: "settled" | "active" | null) =>
    Story.projection(threadId, (p) => {
      assert.equal(p.thread.settledOverride, expected);
    });

  /** A lead or normal thread with a child at work, which the user then settles. */
  const settledWithChild = (parent: ThreadId, child: ThreadId, lead: boolean) => [
    Story.runningTurn(parent, "launch checkout"),
    ...(lead ? [Story.when(tag(parent, LEAD_THREAD_TAG))] : []),
    Story.when(Thread.delegate(parent, "free shipping", { as: child, completionWake: "always" })),
    Story.turnStarts(child, /free shipping/),
    Story.emit(Provider.turnCompleted(parent)),
    Story.when(Thread.watchPr(parent, 7)),
    Story.advance("1 second"),
    Story.when(Thread.settle(parent)),
    settled(parent, "settled"),
  ];

  const childFinishes = (child: ThreadId) => [
    Story.advance("1 second"),
    Story.emit(Provider.assistantMessage(child, "SHIPPING_DONE")),
    Story.emit(Provider.turnCompleted(child)),
  ];

  it.effect("keeps a settled lead settled while its work goes on, and quiet", () => {
    const { wrapProjectionStore, react } = makeReactions();
    const story = Story.make({ name: "lead-stays-settled", wrapProjectionStore });
    const lead = Thread.ref("quiet-lead");
    const child = Thread.ref("quiet-child");
    return story(
      ...settledWithChild(lead, child, true),
      Story.projection(lead, (p) => {
        assert.isDefined(p.thread.pullRequests?.[0]?.watch);
      }),
      ...childFinishes(child),
      Story.when(reportsAreDue(lead)),
      // The wake runs in the session the lead still has.
      Story.turnStarts(lead, /SHIPPING_DONE/),
      Story.emit(Provider.assistantMessage(lead, "Noted, nothing for the user.")),
      Story.emit(Provider.turnCompleted(lead)),
      Story.when(react(lead)),
      settled(lead, "settled"),
      Story.runs(lead, ["completed", "completed"]),
      Story.shell(lead, (shell) => {
        assert.isTrue(shell.latestRunQuiet);
      }),

      Story.when(
        Thread.send(lead, "hourly check", { scheduledTaskId: ScheduledTaskId.make("hourly") }),
      ),
      Story.when(reportsAreDue(lead)),
      Story.turnStarts(lead, /hourly check/),
      Story.emit(Provider.turnCompleted(lead)),
      settled(lead, "settled"),

      Story.when(Thread.send(lead, "how is it going?")),
      settled(lead, null),
      Story.turnStarts(lead, /how is it going/),
      Story.emit(Provider.assistantMessage(lead, "Fine.")),
      Story.emit(Provider.turnCompleted(lead)),
      Story.shell(lead, (shell) => {
        assert.isFalse(shell.latestRunQuiet);
      }),
    );
  });

  for (const isLead of [true, false]) {
    it.effect(
      isLead
        ? "keeps a lead that asked to stay open so through its reports, and writes it once"
        : "lets a wake end a normal thread's wish to stay open, as before",
      () => {
        const name = isLead ? "open-lead" : "open-thread";
        const story = Story.make({ name });
        const parent = Thread.ref(name);
        const child = Thread.ref(`${name}-child`);
        const records = (expected: number) =>
          Story.when({
            _tag: "CommandBuilder",
            label: `${expected} changes of where it stands`,
            threadId: parent,
            build: Effect.fnUntraced(function* (ctx, tid) {
              const throughSequence = yield* ctx.orchestrator.getThreadEventSequence(tid);
              const changes = yield* ctx.orchestrator
                .streamStoredEventsFrom({
                  threadId: tid,
                  afterSequence: 0,
                  throughSequence,
                  eventType: "thread.unsettled",
                })
                .pipe(Stream.runCollect);
              assert.lengthOf(Array.from(changes), expected);
              return {
                type: "thread.auto-settle.set" as const,
                commandId: ctx.nextCommandId("noop"),
                threadId: tid,
                enabled: true,
              };
            }, Effect.orDie),
          });
        return story(
          Story.runningTurn(parent, "launch checkout"),
          ...(isLead ? [Story.when(tag(parent, LEAD_THREAD_TAG))] : []),
          Story.when(
            Thread.delegate(parent, "free shipping", { as: child, completionWake: "always" }),
          ),
          Story.turnStarts(child, /free shipping/),
          Story.when(Thread.unsettle(parent)),
          settled(parent, "active"),
          records(1),
          Story.when(Thread.unsettle(parent)),
          records(isLead ? 1 : 2),
          Story.emit(Provider.turnCompleted(parent)),
          ...childFinishes(child),
          ...(isLead ? [Story.when(reportsAreDue(parent))] : []),
          Story.turnStarts(parent, /SHIPPING_DONE/),
          settled(parent, isLead ? "active" : null),
          records(isLead ? 1 : 3),
          Story.emit(Provider.turnCompleted(parent)),

          Story.when(Thread.send(parent, "how is it going?")),
          settled(parent, null),
          Story.turnStarts(parent, /how is it going/),
          Story.emit(Provider.turnCompleted(parent)),
        );
      },
    );
  }

  it.effect("tells a settled lead what a later follow-up to its child brought", () => {
    const { wrapProjectionStore } = makeReactions();
    const story = Story.make({ name: "lead-settled-follow-up", wrapProjectionStore });
    const lead = Thread.ref("followed-up-lead");
    const child = Thread.ref("followed-up-child");
    return story(
      ...settledWithChild(lead, child, true),
      ...childFinishes(child),
      Story.when(reportsAreDue(lead)),
      Story.turnStarts(lead, /SHIPPING_DONE/),
      Story.emit(Provider.turnCompleted(lead)),
      Story.when(
        Thread.send(child, "clear the old copies", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: Thread.ref("follow-up-peer"),
        }),
      ),
      Story.turnStarts(child, /clear the old copies/),
      Story.advance("1 second"),
      Story.emit(Provider.assistantMessage(child, "CLEARED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.when(reportsAreDue(lead)),
      Story.turnStarts(lead, /CLEARED/),
      Story.emit(Provider.turnCompleted(lead)),
      settled(lead, "settled"),
    );
  });

  for (const isSettled of [true, false]) {
    it.effect(
      `tells ${isSettled ? "a settled" : "an open"} lead that hit a usage limit what its thread brought`,
      () => {
        const { wrapProjectionStore, react } = makeReactions();
        const story = Story.make({ name: `lead-usage-limit-${isSettled}`, wrapProjectionStore });
        const lead = Thread.ref("limited-lead");
        const child = Thread.ref("limited-child");
        return story(
          Story.runningTurn(lead, "launch checkout"),
          Story.when(tag(lead, LEAD_THREAD_TAG)),
          Story.when(
            Thread.delegate(lead, "free shipping", { as: child, completionWake: "always" }),
          ),
          Story.turnStarts(child, /free shipping/),
          Story.emit(
            Provider.turnFailed(lead, { class: "usage_limit", message: "Usage limit reached" }),
          ),
          Story.advance("1 minute"),
          ...(isSettled ? [Story.when(Thread.settle(lead))] : []),
          Story.advance("6 hours"),
          ...childFinishes(child),
          Story.when(reportsAreDue(lead)),
          Story.turnStarts(lead, /SHIPPING_DONE/),
          Story.emit(Provider.turnCompleted(lead)),
          Story.when(react(lead)),
          settled(lead, isSettled ? "settled" : null),
        );
      },
    );
  }

  it.effect("keeps a report until the turn a usage limit ended goes on by itself", () => {
    const story = Story.make({ name: "lead-usage-limit-resumes" });
    const lead = Thread.ref("resuming-lead");
    return story(
      Story.runningTurn(lead, "launch checkout"),
      Story.when(tag(lead, LEAD_THREAD_TAG)),
      Story.emit(
        Provider.turnFailed(lead, {
          class: "usage_limit",
          message: "Usage limit reached",
          resetInMs: 60 * 60_000,
        }),
      ),
      Story.when(armResume(lead)),
      Story.advance("1 minute"),
      Story.when(
        Thread.send(lead, "the build is green", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: Thread.ref("reporting-peer"),
        }),
      ),
      Story.advance("3 minutes"),
      Story.when(reportsAreDue(lead)),
      Story.runs(lead, ["failed", "queued"]),
    );
  });

  it.effect("brings a settled lead back once it writes to the user", () => {
    const { wrapProjectionStore, react } = makeReactions();
    const story = Story.make({ name: "lead-writes", wrapProjectionStore });
    const lead = Thread.ref("writing-lead");
    const child = Thread.ref("writing-child");
    return story(
      ...settledWithChild(lead, child, true),
      ...childFinishes(child),
      Story.when(reportsAreDue(lead)),
      Story.turnStarts(lead, /SHIPPING_DONE/),
      Story.emit(sendToUser(lead, "Free shipping works")),
      Story.when(react(lead)),
      settled(lead, "active"),
      Story.emit(Provider.turnCompleted(lead)),
      Story.shell(lead, (shell) => {
        assert.isFalse(shell.latestRunQuiet);
        assert.isNotNull(shell.leadSpokeAt ?? null);
      }),

      // A later silent turn does not take back what the user has not read.
      Story.advance("1 second"),
      Story.when(Thread.send(lead, "checks passed", { createdBy: "agent" })),
      Story.when(reportsAreDue(lead)),
      Story.turnStarts(lead, /checks passed/),
      Story.emit(Provider.turnCompleted(lead)),
      Story.shell(lead, (shell) => {
        assert.isTrue(shell.latestRunQuiet);
        assert.isTrue(
          DateTime.isLessThan(shell.leadSpokeAt ?? shell.updatedAt, shell.latestRunStartedAt!),
        );
      }),
    );
  });

  it.effect("brings a settled lead back when its thread asks the user", () => {
    const { wrapProjectionStore, react } = makeReactions();
    const story = Story.make({ name: "lead-child-asks", wrapProjectionStore });
    const lead = Thread.ref("asking-lead");
    const child = Thread.ref("asking-child");
    return story(
      ...settledWithChild(lead, child, true),
      Story.advance("1 second"),
      Story.emit(Provider.approvalRequest(child, { id: "deploy" })),
      Story.when(react(child)),
      settled(lead, "active"),
    );
  });

  it.effect("brings a settled lead back when its turn fails", () => {
    const { wrapProjectionStore, react } = makeReactions();
    const story = Story.make({ name: "lead-fails", wrapProjectionStore });
    const lead = Thread.ref("failing-lead");
    const child = Thread.ref("failing-child");
    return story(
      ...settledWithChild(lead, child, true),
      ...childFinishes(child),
      Story.when(reportsAreDue(lead)),
      Story.turnStarts(lead, /SHIPPING_DONE/),
      Story.emit(Provider.turnFailed(lead, { message: "The model is overloaded" })),
      Story.when(react(lead)),
      settled(lead, "active"),
    );
  });

  it.effect("never lets a lead settle itself while a thread under it is open", () => {
    const { wrapProjectionStore, maySettleItself } = makeReactions();
    const story = Story.make({ name: "lead-self-settle", wrapProjectionStore });
    const lead = Thread.ref("open-lead");
    const child = Thread.ref("open-child");
    return story(
      Story.when(Thread.create(lead)),
      Story.when(Thread.create(child)),
      Story.when(maySettleItself(lead, true)),
      Story.when(tag(lead, LEAD_THREAD_TAG)),
      Story.when(tag(child, ledByTag(lead))),
      Story.when(maySettleItself(lead, false)),
      Story.when(Thread.settle(child)),
      Story.when(maySettleItself(lead, true)),
    );
  });

  it.effect.each([
    { name: "a normal thread", lead: false, flags: undefined },
    { name: "a lead with the feature off", lead: true, flags: "lead_threads=false" },
  ])("settles and reopens $name as before", ({ lead, flags }) => {
    vi.stubEnv("T3CODE_FEATURE_FLAGS", flags);
    const { wrapProjectionStore, react } = makeReactions();
    const story = Story.make({ name: "normal-thread", wrapProjectionStore });
    const parent = Thread.ref("normal-parent");
    const child = Thread.ref("normal-child");
    return story(
      ...settledWithChild(parent, child, lead),
      Story.call(Provider.unloadThread, { threadId: parent }),
      Story.succeed(Provider.unloadThread),
      Story.projection(parent, (p) => {
        assert.isUndefined(p.thread.pullRequests?.[0]?.watch);
      }),
      ...childFinishes(child),
      settled(parent, null),
      Story.turnStarts(parent, /SHIPPING_DONE/),
      Story.emit(Provider.assistantMessage(parent, "Noted.")),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(react(parent)),
      Story.shell(parent, (shell) => {
        assert.isFalse(shell.latestRunQuiet);
        assert.isUndefined(shell.leadSpokeAt);
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
  });

  it.effect("keeps the night for a summary until one has reached the user", () => {
    const { react, wrapProjectionStore } = makeReactions();
    const story = Story.make({
      name: "lead-catch-up",
      wrapProjectionStore,
      providers: { codex: { idleTimeoutMs: 48 * 3_600_000 } },
    });
    const lead = Thread.ref("night-lead");
    const catchUp = (attempt: string): CommandBuilder => ({
      ...Thread.send(lead, "Catch me up"),
      label: `catch up ${attempt}`,
      build: (ctx, tid) =>
        Effect.succeed({
          type: "message.dispatch",
          commandId: ctx.nextCommandId("catch-up"),
          threadId: tid,
          messageId: MessageId.make(`catch-me-up:1:${tid}:${attempt}:tz=UTC`),
          text: "Catch me up",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "queue_after_active" },
        }),
    });
    const opens = (threadId: ThreadId): CommandBuilder => ({
      _tag: "CommandBuilder",
      label: "open the lead",
      threadId,
      build: Effect.fnUntraced(function* (ctx, tid) {
        return {
          type: "thread.visit",
          commandId: ctx.nextCommandId("open"),
          threadId: tid,
          visitedAt: IsoDateTime.make(DateTime.formatIso(yield* DateTime.now)),
          opened: true,
        };
      }),
    });
    const tags = (check: (names: ReadonlyArray<string>) => void) =>
      Story.projection(lead, (p) =>
        check((p.thread.tags ?? []).map((name) => name.split(":").slice(0, 2).join(":"))),
      );
    const night = /from [^\n]*T01:00:00[^\n]* until now/;
    return story(
      Story.runningTurn(lead, "launch checkout"),
      Story.when(tag(lead, LEAD_THREAD_TAG)),
      Story.emit(Provider.turnCompleted(lead)),
      Story.advance("1 hour"),
      Story.when(opens(lead)),
      Story.advance("9 hours"),
      // The user is back and writes from elsewhere, and only then opens the lead.
      Story.when(Thread.send(lead, "how is it going?")),
      Story.turnStarts(lead, /how is it going\?$/),
      Story.emit(Provider.turnCompleted(lead)),
      Story.advance("5 minutes"),
      Story.when(opens(lead)),
      Story.projection(lead, (p) => {
        const last = breakOf(p.thread);
        assert.equal((last!.backMs - last!.leftMs) / 60_000, 9 * 60);
      }),

      Story.when(catchUp("first")),
      Story.turnStarts(lead, night),
      Story.when(react(lead)),
      tags((names) => assert.notInclude(names, "fork:away")),
      Story.emit(
        Provider.turnFailed(lead, { class: "provider_error", message: "The model is overloaded" }),
      ),
      Story.when(react(lead)),
      tags((names) => {
        assert.include(names, "fork:catch-up-retry");
        assert.include(names, "fork:away");
        assert.notInclude(names, "fork:caught-up");
      }),

      Story.when(catchUp("second")),
      Story.turnStarts(lead, night),
      Story.emit(sendToUser(lead, "Since last night: two things")),
      Story.emit(Provider.turnCompleted(lead)),
      Story.when(react(lead)),
      tags((names) => {
        assert.include(names, "fork:caught-up");
        assert.notInclude(names, "fork:away");
      }),
    );
  });
});
