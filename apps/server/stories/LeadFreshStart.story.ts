import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { FRESH_START_TAG, freshStartAtTag, LEAD_THREAD_TAG } from "@t3tools/shared/leadThreads";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import type { LeadNote } from "../src/orchestration-v2/LeadBriefFork.ts";
import { readLeadBrief } from "../src/orchestration-v2/LeadBriefStoreFork.ts";
import * as LeadFreshStart from "../src/orchestration-v2/LeadFreshStartFork.ts";
import * as LeadReportsWorker from "../src/orchestration-v2/LeadReportsWorkerFork.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../src/orchestration-v2/ProviderSessionManager.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import type { CommandBuilder } from "../testkit/story/ThreadCommands.ts";

const command = (
  threadId: ThreadId,
  label: string,
  build: Extract<CommandBuilder, { readonly peerId?: undefined }>["build"],
): CommandBuilder => ({ _tag: "CommandBuilder", label, threadId, build });

const setTag = (threadId: ThreadId, tag: string, tagged = true) =>
  command(threadId, `${tagged ? "set" : "clear"} ${tag}`, (ctx, tid) =>
    Effect.succeed({
      type: "thread.tag.set",
      commandId: ctx.nextCommandId("tag"),
      threadId: tid,
      tag,
      tagged,
    }),
  );

const NOTE: LeadNote = {
  goal: "Launch checkout.",
  decisions: [],
  replaced: [],
  finished: [],
  repeated: [],
  passedOn: [],
  promises: [],
  corrected: [],
  merged: [],
  enforced: [],
  ruleStates: [],
  noDecision: [],
  rules: [],
  doneWhen: ["Free shipping is merged"],
  openQuestions: [],
  handover: "The free shipping thread is at work.",
};

/** The agent calls `t3_submit_output` in the turn that asked for the note. */
const submitNote = (threadId: ThreadId, note: Partial<LeadNote>, status?: "running") =>
  command(
    threadId,
    "submit the note",
    Effect.fnUntraced(function* (ctx, tid) {
      const { runs } = yield* ctx.orchestrator.getThreadProjection(tid).pipe(Effect.orDie);
      return {
        type: "run.output.submit",
        commandId: ctx.nextCommandId("output"),
        threadId: tid,
        runId: runs.findLast((run) => status === undefined || run.status === status)!.id,
        value: { ...NOTE, ...note },
      };
    }),
  );

const sendToUser = (threadId: ThreadId, text: string) =>
  Provider.turnItem(threadId, {
    id: `item:sent:${text}`,
    type: "dynamic_tool",
    toolName: "mcp__t3-code__send_to_user",
    input: { message: text },
    output: { sentMessage: text },
    status: "completed",
    title: null,
  } as unknown as Parameters<typeof Provider.turnItem>[1]);

/** Stories run no background workers, so these steps do what the worker does. */
const makeFixture = (name: string) => {
  let projections: ProjectionStore.ProjectionStoreV2["Service"] | undefined;
  let sql: SqlClient.SqlClient | undefined;
  const options = {
    name,
    // Idle sessions stay loaded, so the stories need not answer for putting them away.
    providers: { codex: { idleTimeoutMs: 24 * 60 * 60_000 } },
    wrapProjectionStore: (store: ProjectionStore.ProjectionStoreV2["Service"]) => {
      projections = store;
      return store;
    },
    // The story kit hands its database to nobody, so this layer, built on it, takes it along.
    continuationRequests: Layer.merge(
      ProviderContinuationRequests.layer,
      Layer.effectDiscard(
        Effect.map(Effect.serviceOption(SqlClient.SqlClient), (found) => {
          sql = Option.getOrUndefined(found);
        }),
      ),
    ),
  };
  const nothing = (label: string, threadId: ThreadId, work: Effect.Effect<void>) =>
    command(threadId, label, (ctx, tid) =>
      Effect.as(work, {
        type: "thread.auto-settle.set",
        commandId: ctx.nextCommandId("noop"),
        threadId: tid,
        enabled: true,
      }),
    );
  return {
    story: Story.make(options),
    /** The worker looks at the thread; `restarted` is a new server doing it at its start. */
    worker: (threadId: ThreadId, how: "event" | "restarted" = "event") =>
      command(
        threadId,
        `lead fresh start worker (${how})`,
        Effect.fnUntraced(function* (ctx, tid) {
          const { handle, catchUp } = yield* LeadFreshStart.make.pipe(
            Effect.provideService(Orchestrator.OrchestratorV2, ctx.orchestrator),
            Effect.provideService(ProjectionStore.ProjectionStoreV2, projections!),
            Effect.provideService(ProviderSessionManager.ProviderSessionManagerV2, {
              get: () => Effect.succeedNone,
            } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
            Effect.provideService(SqlClient.SqlClient, sql!),
          );
          const { runs } = yield* ctx.orchestrator.getThreadProjection(tid).pipe(Effect.orDie);
          const event = { type: "run.updated", threadId: tid, payload: runs.at(-1)! };
          yield* (how === "event" ? handle(event as Parameters<typeof handle>[0]) : catchUp).pipe(
            Effect.provideService(SqlClient.SqlClient, sql!),
          );
          return {
            type: "thread.auto-settle.set",
            commandId: ctx.nextCommandId("noop"),
            threadId: tid,
            enabled: true,
          };
        }),
      ),
    /** The worker that moves waiting reports looks at the lead. */
    reports: (threadId: ThreadId) =>
      command(
        threadId,
        "lead reports worker",
        Effect.fnUntraced(function* (ctx, tid) {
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
      ),
    brief: (
      threadId: ThreadId,
      check: (brief: Effect.Success<ReturnType<typeof readLeadBrief>>) => void,
    ) =>
      nothing(
        "read the brief",
        threadId,
        Effect.suspend(() =>
          readLeadBrief(threadId).pipe(
            Effect.map(check),
            Effect.provideService(SqlClient.SqlClient, sql!),
            Effect.orDie,
          ),
        ),
      ),
  };
};

const FULL = { usedTokens: 250_000, maxTokens: 1_000_000 };
const sessionOf = (p: OrchestrationV2ThreadProjection, run: number) =>
  p.runs[run]!.providerThreadId;

describe("lead fresh start", () => {
  /** A lead over the limit that just finished its first turn. */
  const fullLead = (lead: ThreadId, prompt = "Launch checkout, but never touch production") => [
    Story.runningTurn(lead, prompt),
    Story.when(setTag(lead, LEAD_THREAD_TAG)),
    Story.when(setTag(lead, FRESH_START_TAG)),
    Story.emit(Provider.contextUsage(lead, FULL)),
  ];
  const turnEnds = (lead: ThreadId) => [
    Story.advance("1 second"),
    Story.emit(Provider.turnCompleted(lead)),
    Story.advance("1 second"),
  ];

  it.effect("carries decisions, threads and pull requests over two fresh starts", () => {
    const { story, worker, brief } = makeFixture("lead-fresh-twice");
    const lead = Thread.ref("fresh-lead");
    const child = Thread.ref("fresh-child");
    return story(
      ...fullLead(lead),
      Story.when(Thread.delegate(lead, "free shipping", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /free shipping/),
      Story.when(Thread.watchPr(lead, 7)),
      Story.emit(sendToUser(lead, "Free shipping is on its way")),
      ...turnEnds(lead),

      Story.when(worker(lead)),
      Story.turnStarts(lead, /\[1\][^\n]*\nLaunch checkout, but never touch production/),
      Story.when(
        submitNote(lead, {
          decisions: [{ message: 1, quote: "never touch production", about: "where to work" }],
        }),
      ),
      ...turnEnds(lead),
      Story.when(worker(lead)),
      // The brief, the live list, the watched pull request and the last words all reach it.
      Story.turnStarts(
        lead,
        /free shipping[^\n]*: working[\s\S]*\/pull\/7[^\n]*watches it for you[\s\S]*You: Free shipping is on its way[\s\S]*<lead_brief>[\s\S]*"never touch production" about: where to work/,
      ),
      Story.when(worker(lead)),
      ...turnEnds(lead),
      Story.projection(lead, (p) => {
        assert.equal(sessionOf(p, 1), sessionOf(p, 0));
        assert.notEqual(sessionOf(p, 2), sessionOf(p, 1));
        assert.isDefined(p.thread.pullRequests?.[0]?.watch);
        assert.equal(p.messages.filter(({ role }) => role === "user").length, 3);
      }),
      // The fresh context is small, so nothing more happens.
      Story.when(worker(lead)),
      Story.runs(lead, ["completed", "completed", "completed"]),

      // A child from before the fresh start reports to the new session.
      Story.emit(Provider.assistantMessage(child, "SHIPPING_DONE")),
      Story.emit(Provider.turnCompleted(child)),
      Story.when(
        command(
          lead,
          "waiting reports are due",
          Effect.fnUntraced(function* (ctx, tid) {
            yield* ctx.orchestrator.startQueuedRuns(tid).pipe(Effect.orDie);
            return {
              type: "thread.auto-settle.set",
              commandId: ctx.nextCommandId("noop"),
              threadId: tid,
              enabled: true,
            };
          }),
        ),
      ),
      Story.turnStarts(lead, /SHIPPING_DONE/),
      ...turnEnds(lead),
      Story.when(Thread.send(lead, "Use the blue button")),
      Story.turnStarts(lead, /blue button/),
      Story.emit(Provider.contextUsage(lead, FULL)),
      ...turnEnds(lead),
      Story.when(Thread.send(lead, "Thanks")),
      Story.turnStarts(lead, /Thanks/),
      ...turnEnds(lead),
      Story.projection(lead, (p) => {
        assert.equal(sessionOf(p, 3), sessionOf(p, 2));
      }),

      Story.when(worker(lead)),
      // Only what is new has to be sorted; the kept decision is shown as kept.
      Story.turnStarts(
        lead,
        /already keeps:\n- \[1\][^\n]*never touch production[^\n]*\n\n[\s\S]*to sort, by number:\n\[2\]/,
      ),
      // It sorts neither message and does not mention the old decision.
      Story.when(submitNote(lead, { noDecision: [3] })),
      ...turnEnds(lead),
      Story.when(worker(lead)),
      Story.turnStarts(
        lead,
        /"never touch production" about: where to work[\s\S]*you did not sort, in full:\n\[2\][^\n]*\nUse the blue button$/,
      ),
      Story.when(
        brief(lead, (read) => {
          assert.deepEqual(
            read?.decisions.map(({ quote }) => quote),
            ["never touch production"],
          );
          assert.deepEqual(
            read?.unsorted.map(({ quote }) => quote),
            ["Use the blue button"],
          );
        }),
      ),
    );
  });

  it.effect("never cuts into anything that runs, waits or asks", () => {
    const { story, worker } = makeFixture("lead-fresh-waits");
    const lead = Thread.ref("busy-lead");
    const asked = Thread.ref("asking-lead");
    const watching = Thread.ref("watching-lead");
    return story(
      ...fullLead(lead),
      Story.when(worker(lead, "restarted")),
      Story.when(Thread.queue(lead, "and the coupon")),
      Story.when(worker(lead, "restarted")),
      Story.runs(lead, ["running", "queued"]),

      ...fullLead(asked),
      Story.emit(Provider.userInputRequest(asked, { id: "which", responseMode: "message" })),
      ...turnEnds(asked),
      Story.when(worker(asked)),
      Story.runs(asked, ["completed"]),

      ...fullLead(watching),
      Story.emit(
        Provider.backgroundTasks(watching, [
          { taskId: "build", kind: "command", description: "pnpm build" } as never,
        ]),
      ),
      ...turnEnds(watching),
      Story.when(worker(watching)),
      Story.runs(watching, ["completed"]),
    );
  });

  it.effect("answers a message that arrives during the change once, and carries it over", () => {
    const { story, worker } = makeFixture("lead-fresh-message");
    const lead = Thread.ref("chatty-lead");
    return story(
      ...fullLead(lead),
      ...turnEnds(lead),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /lead_note_request/),
      Story.when(submitNote(lead, { noDecision: [1] })),
      Story.advance("1 second"),
      Story.when(Thread.queue(lead, "Is the coupon done?")),
      Story.when(Thread.queue(lead, "And is it red?")),
      ...turnEnds(lead),
      // Both were waiting, so they run in the old context first.
      Story.when(worker(lead)),
      Story.turnStarts(lead, /^(?![\s\S]*lead_fresh_start)[\s\S]*Is the coupon done\?$/),
      Story.emit(sendToUser(lead, "Yes, it is done")),
      ...turnEnds(lead),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /And is it red\?$/),
      // It forgot `send_to_user`; the user sees this reply all the same.
      Story.emit(Provider.assistantMessage(lead, "Yes, red")),
      ...turnEnds(lead),
      Story.when(worker(lead)),
      Story.turnStarts(
        lead,
        /already handled:[\s\S]*User: Is the coupon done\?[\s\S]*User: And is it red\?[\s\S]*You: Yes, it is done[\s\S]*You: Yes, red[\s\S]*lead_fresh_start/,
      ),
      ...turnEnds(lead),
      Story.projection(lead, (p) => {
        const sessions = p.runs.map((_, index) => sessionOf(p, index));
        assert.equal(new Set(sessions.slice(0, 4)).size, 1);
        assert.notEqual(sessions[4], sessions[3]);
      }),
    );
  });

  it.effect("carries over reports that waited while the note was written", () => {
    const { story, worker } = makeFixture("lead-fresh-reports");
    const lead = Thread.ref("reported-lead");
    const agent = { createdBy: "agent", creationSource: "mcp" } as const;
    return story(
      ...fullLead(lead),
      ...turnEnds(lead),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /lead_note_request/),
      Story.when(submitNote(lead, { noDecision: [1] })),
      Story.when(Thread.send(lead, "report A", agent)),
      Story.when(Thread.send(lead, "report B", agent)),
      ...turnEnds(lead),
      // The old context reads both, after the note.
      Story.turnStarts(lead, /^(?![\s\S]*lead_fresh_start)[\s\S]*report A[\s\S]*report B/),
      ...turnEnds(lead),
      Story.when(worker(lead, "restarted")),
      Story.turnStarts(
        lead,
        /What else reached you[\s\S]*report A[\s\S]*report B[\s\S]*lead_fresh_start/,
      ),
      ...turnEnds(lead),
    );
  });

  it.effect.each([1, 2, 5])("loses none of %i reports when a start fails on the way", (count) => {
    const { story, worker, reports } = makeFixture(`lead-fresh-failures-${count}`);
    const names = Array.from({ length: count }, (_, index) => `REPORT_${index + 1}`);
    const all = new RegExp(
      `^${names
        .map((name) => `(?=[\\s\\S]*${name})(?![\\s\\S]*${name}[\\s\\S]*${name})`)
        .join("")}`,
    );
    const noted = Thread.ref("note-refused-lead");
    const between = Thread.ref("reports-refused-lead");
    const fresh = Thread.ref("fresh-refused-lead");
    const arrive = (lead: ThreadId) =>
      names.map((name, index) =>
        Story.when(
          Thread.send(lead, name, {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: Thread.ref(`agent-${index}`),
          }),
        ),
      );
    const refused = (lead: ThreadId, text: RegExp) => [
      Story.call(Provider.startTurn, { threadId: lead, text }),
      Story.fail(Provider.startTurn, Provider.startError("session died")),
      Story.when(reports(lead)),
      Story.advance("2 minutes"),
      Story.when(reports(lead)),
    ];
    const noteStarts = (lead: ThreadId) => [
      ...fullLead(lead),
      ...turnEnds(lead),
      Story.when(worker(lead)),
    ];
    return story(
      // The note never starts: the reports go to the old context.
      ...noteStarts(noted),
      Story.call(Provider.startTurn, { threadId: noted, text: /lead_note_request/ }),
      ...arrive(noted),
      Story.fail(Provider.startTurn, Provider.startError("session died")),
      Story.when(reports(noted)),
      Story.advance("2 minutes"),
      Story.when(reports(noted)),
      Story.turnStarts(noted, all),
      ...turnEnds(noted),

      // The turn between the note and the fresh start fails, then the fresh one carries them.
      ...noteStarts(between),
      Story.turnStarts(between, /lead_note_request/),
      Story.when(submitNote(between, { noDecision: [1] })),
      ...arrive(between),
      ...turnEnds(between),
      ...refused(between, all),
      Story.turnStarts(between, all),
      ...turnEnds(between),
      Story.when(worker(between, "restarted")),
      Story.turnStarts(between, new RegExp(`${all.source}[\\s\\S]*lead_fresh_start`)),
      ...turnEnds(between),

      // The fresh turn itself never starts, with reports behind it.
      ...noteStarts(fresh),
      Story.turnStarts(fresh, /lead_note_request/),
      Story.when(submitNote(fresh, { noDecision: [1] })),
      ...turnEnds(fresh),
      Story.when(worker(fresh)),
      Story.call(Provider.startTurn, { threadId: fresh, text: /lead_fresh_start/ }),
      ...arrive(fresh),
      Story.fail(Provider.startTurn, Provider.startError("session died")),
      Story.when(reports(fresh)),
      Story.advance("2 minutes"),
      Story.when(reports(fresh)),
      // It begins the empty context, so it brings the brief along.
      Story.turnStarts(fresh, new RegExp(`${all.source}[\\s\\S]*Your last brief`)),
      ...turnEnds(fresh),
      Story.when(Thread.send(fresh, "how is it going?")),
      Story.turnStarts(fresh, /^(?![\s\S]*Your last brief)[\s\S]*how is it going/),
      ...turnEnds(fresh),
    );
  });

  it.effect("reads a history too long for one note back at once, not hours later", () => {
    const { story, worker, brief } = makeFixture("lead-fresh-long-history");
    const lead = Thread.ref("old-lead");
    const long = (name: string) => `${name} ${"x".repeat(19_000)}`;
    return story(
      ...fullLead(lead, long("Never deploy on a Friday.")),
      ...turnEnds(lead),
      ...["two", "three", "four", "five"].flatMap((name) => [
        Story.when(Thread.send(lead, long(name))),
        Story.turnStarts(lead, new RegExp(`${name} x+$`)),
        ...turnEnds(lead),
      ]),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /1 older messages of the user do not fit here[\s\S]*\n\[2\] /),
      Story.when(submitNote(lead, { noDecision: [2, 3, 4, 5] })),
      ...turnEnds(lead),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /Not read back yet: 1\n/),
      ...turnEnds(lead),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /to sort, by number:\n\[1\] [^\n]*\nNever deploy on a Friday/),
      Story.when(
        submitNote(lead, {
          decisions: [{ message: 1, quote: "Never deploy on a Friday.", about: "deploys" }],
        }),
      ),
      ...turnEnds(lead),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /"Never deploy on a Friday\." about: deploys/),
      ...turnEnds(lead),
      Story.when(worker(lead)),
      Story.when(
        brief(lead, (read) => {
          assert.equal(read?.unreadCount, 0);
        }),
      ),
      Story.projection(lead, (p) => {
        assert.equal(p.runs.length, 9);
      }),
    );
  });

  it.effect("takes the user's words from a comment on a quote", () => {
    const { story, worker } = makeFixture("lead-fresh-comment");
    const lead = Thread.ref("commented-lead");
    const comment = serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("local"),
      threadId: lead,
      messageId: MessageId.make("asked"),
      text: "May guests search the clubs?",
      start: 0,
      end: 28,
      prefix: "",
      suffix: "",
      comment: "yes, on par with the old shop",
    });
    return story(
      ...fullLead(lead),
      Story.advance("1 second"),
      Story.when(Thread.queue(lead, comment)),
      ...turnEnds(lead),
      Story.turnStarts(lead, /on par with the old shop/),
      ...turnEnds(lead),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /\[2\][^\n]*\nMay guests search the clubs\?\nComment: yes, on par/),
      Story.when(
        submitNote(lead, {
          decisions: [{ message: 2, quote: "on par with the old shop", about: "guests" }],
          noDecision: [1],
        }),
      ),
      ...turnEnds(lead),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /lead_fresh_start[\s\S]*"on par with the old shop" about: guests/),
      ...turnEnds(lead),
    );
  });

  it.effect("keeps the old context after two unusable notes", () => {
    const { story, worker } = makeFixture("lead-fresh-bad-note");
    const lead = Thread.ref("sloppy-lead");
    return story(
      ...fullLead(lead),
      ...turnEnds(lead),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /lead_note_request/),
      Story.when(
        submitNote(lead, {
          decisions: [{ message: 1, quote: "production is fine", about: "where to work" }],
        }),
      ),
      ...turnEnds(lead),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /not accepted:\n"production is fine" is not in the user's message 1/),
      // This time it ends the turn without a note.
      ...turnEnds(lead),
      Story.when(worker(lead)),
      Story.when(Thread.send(lead, "How is it going?")),
      Story.turnStarts(lead, /How is it going/),
      ...turnEnds(lead),
      Story.when(worker(lead)),
      Story.when(worker(lead, "restarted")),
      Story.runs(lead, ["completed", "completed", "completed", "completed"]),
      Story.projection(lead, (p) => {
        assert.equal(new Set(p.runs.map((run) => run.providerThreadId)).size, 1);
      }),
    );
  });

  it.effect("goes on after a restart between the note and the fresh start, once", () => {
    const { story, worker } = makeFixture("lead-fresh-restart");
    const lead = Thread.ref("restarted-lead");
    return story(
      ...fullLead(lead),
      ...turnEnds(lead),
      Story.when(worker(lead, "restarted")),
      Story.turnStarts(lead, /lead_note_request/),
      Story.when(submitNote(lead, { noDecision: [1] })),
      ...turnEnds(lead),
      Story.reconcile("startup"),
      Story.when(worker(lead, "restarted")),
      Story.turnStarts(lead, /lead_fresh_start/),
      ...turnEnds(lead),
      Story.reconcile("startup"),
      Story.when(worker(lead, "restarted")),
      Story.when(worker(lead)),
      Story.runs(lead, ["completed", "completed", "completed"]),
    );
  });

  it.effect("finishes a note the server stopped in the middle of", () => {
    const { story, worker } = makeFixture("lead-fresh-restart-note");
    const lead = Thread.ref("stopped-lead");
    return story(
      ...fullLead(lead),
      ...turnEnds(lead),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /lead_note_request/),
      Story.reconcile("startup"),
      Story.when(worker(lead, "restarted")),
      Story.when(Thread.queue(lead, "Still there?")),
      // T3 Code resumes the turn, which still owes the note.
      Story.turnStarts(lead, /t3_submit_output/),
      Story.when(submitNote(lead, { noDecision: [1] }, "running")),
      ...turnEnds(lead),
      Story.turnStarts(lead, /Still there\?$/),
      ...turnEnds(lead),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /User: Still there\?[\s\S]*lead_fresh_start/),
      ...turnEnds(lead),
      Story.when(worker(lead)),
      Story.projection(lead, (p) => {
        assert.equal(p.runs.filter((run) => run.freshContext === true).length, 1);
        assert.equal(p.runs.at(-1)?.status, "completed");
      }),
    );
  });

  it.effect(
    "starts fresh at the lead's own limit, also after a restart, until that is gone",
    () => {
      const { story, worker } = makeFixture("lead-fresh-own-limit");
      const lead = Thread.ref("own-limit-lead");
      return story(
        ...fullLead(lead),
        Story.when(setTag(lead, freshStartAtTag(350_000))),
        ...turnEnds(lead),
        Story.when(worker(lead)),
        Story.when(worker(lead, "restarted")),
        // 250,000 tokens are above the usual limit, and below this lead's own.
        Story.runs(lead, ["completed"]),

        Story.when(Thread.send(lead, "go on")),
        Story.turnStarts(lead, /go on$/),
        Story.emit(Provider.contextUsage(lead, { ...FULL, usedTokens: 350_000 })),
        ...turnEnds(lead),
        Story.when(worker(lead, "restarted")),
        Story.turnStarts(lead, /lead_note_request/),
        Story.when(submitNote(lead, { noDecision: [1, 2] })),
        ...turnEnds(lead),
        Story.when(worker(lead)),
        Story.turnStarts(lead, /lead_fresh_start/),
        ...turnEnds(lead),

        // The new context has the same limit, and the usual one once it is taken back.
        ...["and on", "and on", "and on"].flatMap((text) => [
          Story.when(Thread.send(lead, text)),
          Story.turnStarts(lead, new RegExp(`${text}$`)),
          Story.emit(Provider.contextUsage(lead, FULL)),
          ...turnEnds(lead),
        ]),
        Story.when(worker(lead)),
        Story.runs(
          lead,
          Array.from({ length: 7 }, () => "completed" as const),
        ),
        Story.when(setTag(lead, freshStartAtTag(350_000), false)),
        Story.when(worker(lead)),
        Story.turnStarts(lead, /lead_note_request/),
      );
    },
  );

  it.effect("starts fresh only where it is switched on, which one tag changes at once", () => {
    const { story, worker } = makeFixture("lead-fresh-switch");
    const normal = Thread.ref("normal-thread");
    const lead = Thread.ref("switched-lead");
    const flag = (value: string) =>
      command(lead, `lead_fresh_start=${value}`, (ctx, tid) =>
        Effect.sync(() => {
          vi.stubEnv("T3CODE_FEATURE_FLAGS", `lead_fresh_start=${value}`);
          return {
            type: "thread.auto-settle.set" as const,
            commandId: ctx.nextCommandId("noop"),
            threadId: tid,
            enabled: true,
          };
        }),
      );
    return story(
      Story.runningTurn(normal, "launch checkout"),
      Story.when(setTag(normal, FRESH_START_TAG)),
      Story.emit(Provider.contextUsage(normal, FULL)),
      ...turnEnds(normal),
      Story.when(worker(normal)),
      Story.runs(normal, ["completed"]),

      ...fullLead(lead),
      Story.when(setTag(lead, FRESH_START_TAG, false)),
      ...turnEnds(lead),
      Story.when(worker(lead)),
      Story.when(worker(lead, "restarted")),
      Story.runs(lead, ["completed"]),
      // Without the switch `/clear` is anyone's `/clear`.
      Story.when(Thread.send(lead, "a clean slate", { freshContext: true })),
      Story.turnStarts(lead, /^(?![\s\S]*lead_state)[\s\S]*a clean slate$/),
      Story.emit(Provider.contextUsage(lead, FULL)),
      ...turnEnds(lead),
      ...["go on", "and on", "and on"].flatMap((text) => [
        Story.when(Thread.send(lead, text)),
        Story.turnStarts(lead, new RegExp(`${text}$`)),
        ...turnEnds(lead),
      ]),

      Story.when(setTag(lead, FRESH_START_TAG)),
      Story.when(flag("false")),
      Story.when(worker(lead)),
      Story.runs(lead, ["completed", "completed", "completed", "completed", "completed"]),
      Story.when(setTag(lead, FRESH_START_TAG, false)),
      Story.when(flag("true")),
      Story.when(worker(lead)),
      Story.turnStarts(lead, /lead_note_request/),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
  });
});
