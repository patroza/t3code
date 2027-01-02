import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import {
  FRESH_START_TAG,
  formerLedByTagOf,
  freshStartAtOf,
  freshStartAtTag,
  isLeadThread,
  LEAD_THREAD_TAG,
  ledByTag,
  ledByTagOf,
  mayStartFresh,
  wasLedByTag,
} from "@t3tools/shared/leadThreads";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as DelegatedTaskQuestionReactor from "../../orchestration-v2/DelegatedTaskQuestionReactor.ts";
import { WakeWork } from "../../orchestration-v2/FamilyUpdateFork.ts";
import type { StoredBrief } from "../../orchestration-v2/LeadBriefFork.ts";
import { latestBrief } from "../../orchestration-v2/LeadBriefStoreFork.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { landFamily } from "./familyLandingFork.ts";
import {
  adopt,
  at,
  childrenAt,
  create,
  createLead,
  delegate,
  finished,
  holdTurns,
  type Machine,
  makeNetwork,
  move,
  name,
  parentAt,
  quiet,
  running,
  saidTo,
  say,
  settle,
} from "./FamilyLinksFork.testkit.ts";
import { briefEvents, cardEvents, layerTestHost, until } from "./WholeThreadMoveFork.testkit.ts";

it.live(
  "a child still at work reports to its lead's new place once, and follows it when idle",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const net = yield* makeNetwork();
        const a = yield* net.machine("Alpha");
        const b = yield* net.machine("Beta");
        yield* net.link(a, b);
        const lead = yield* createLead(a, "thread:lead");
        const child = yield* adopt(a, lead, "thread:child");
        const release = yield* holdTurns(a);
        yield* say(a, child, "Begin");
        yield* until(a, child, ({ runs }) => runs.at(-1)?.status === "running");

        const there = yield* move(a, lead, b);
        yield* settle(a);
        const stored = b.sql`SELECT COUNT(*) AS rows FROM orchestration_command_receipts`;
        const before = yield* stored;
        yield* settle(a, b);
        // As long as nothing changes, looking again stores nothing.
        expect(yield* stored).toEqual(before);
        // It works for the lead it had when it began, and the lead lists it once, at work.
        expect(yield* parentAt(a, child)).toEqual({
          environmentId: a.environmentId,
          threadId: lead,
        });
        expect(yield* childrenAt(b, there)).toEqual([
          { at: `${a.environmentId}/${child}`, status: "running", result: null },
        ]);

        yield* release;
        yield* finished(a, child);
        yield* settle(a);
        yield* settle(a);
        expect(yield* childrenAt(b, there)).toEqual([
          { at: `${a.environmentId}/${child}`, status: "completed", result: "Alpha replied." },
        ]);
        const reports = yield* saidTo(b, there, "Alpha replied.");
        expect(reports).toMatchObject([
          { createdBy: "agent", notification: { outcome: "completed" } },
        ]);
        expect(yield* parentAt(a, child)).toEqual({
          environmentId: b.environmentId,
          threadId: there,
        });
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

/** A lead whose turn is open, so that it can delegate, and children on two machines. */
const family = Effect.fn("family")(function* (
  a: Machine,
  far: Machine,
  { working = false }: { readonly working?: boolean } = {},
) {
  const lead = yield* createLead(a, "thread:lead");
  const near = yield* adopt(a, lead, "thread:near");
  yield* say(a, near, "Begin");
  yield* finished(a, near);
  const release = yield* holdTurns(a);
  const releaseFar = working ? yield* holdTurns(far) : Effect.void;
  yield* say(a, lead, "Begin");
  yield* until(a, lead, ({ runs }) => runs.some(({ status }) => status === "running"));
  const { child, taskId } = yield* delegate(a, lead, far, "far");
  if (!working)
    yield* until(a, lead, ({ subagents }) =>
      subagents.some(({ id, result }) => id === taskId && result !== null),
    );
  yield* release;
  // The report of a finished child may still wait, as a quiet lead collects them for a while.
  yield* until(a, lead, ({ runs }) =>
    runs.every(({ status }) => status === "completed" || status === "queued"),
  );
  return { lead, near, far: child, releaseFar };
});

/** Every link of the family is right, and nothing of it is left at the old place. */
const expectFamily = Effect.fn("expectFamily")(function* (
  on: { readonly lead: Machine; readonly near: Machine; readonly far: Machine },
  ids: { readonly lead: ThreadId; readonly near: ThreadId; readonly far: ThreadId },
) {
  const lead = at(on.lead, ids.lead);
  expect(yield* parentAt(on.near, ids.near)).toEqual(lead);
  expect(yield* parentAt(on.far, ids.far)).toEqual(lead);
  for (const role of ["lead", "near", "far"] as const) {
    const { thread } = yield* on[role].projections.getThreadRecords(ids[role], []);
    expect([role, isLeadThread(thread)]).toEqual([role, role === "lead"]);
  }
  const listed = yield* childrenAt(on.lead, ids.lead);
  expect(new Set(listed.map((child) => child.at))).toEqual(
    new Set([name(on.near, ids.near), name(on.far, ids.far)]),
  );
  expect(listed.every(({ status }) => status === "completed")).toBe(true);
});

it.live.each(
  [
    ["t3_thread_import", undefined],
    ["t3_thread_family", "parent"],
    ["t3_thread_family", "tasks"],
  ].flatMap(([tool, change]) =>
    (["before", "after"] as const).map((when) => ({ tool: tool!, change, when })),
  ),
)("all links follow a lead after a stop $when $tool $change", ({ tool, change, when }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const b = yield* net.machine("Beta");
      const c = yield* net.machine("Gamma");
      yield* net.link(a, b);
      yield* net.link(a, c, "auto");
      const { lead, near, far, releaseFar } = yield* family(a, c, { working: true });
      const reached = yield* net.stopAt({ tool, when, ...(change ? { change } : {}) });
      yield* Effect.forkScoped(move(a, lead, b));
      // A change of links comes only once the far child is idle; the rest does not wait for it.
      if (change === "parent") {
        yield* until(a, lead, ({ thread }) => thread.handoff?.state === "departed");
        yield* releaseFar;
        yield* until(a, lead, ({ subagents }) => subagents.every(({ result }) => result !== null));
        yield* Effect.forkScoped(settle(a));
      }
      yield* reached;
      for (const one of [a, b, c]) yield* one.restart;
      const { thread } = yield* until(
        a,
        lead,
        (projection) => projection.thread.handoff?.state === "departed",
      );
      const there = (thread.handoff as { readonly threadId: ThreadId }).threadId;
      yield* settle(a);
      yield* releaseFar;
      yield* until(a, lead, ({ subagents }) => subagents.every(({ result }) => result !== null));
      yield* settle(a, b, c, a);
      yield* expectFamily({ lead: b, near: a, far: c }, { lead: there, near, far });
      expect(yield* saidTo(b, there, "Delegated task")).toHaveLength(1);
      const left = yield* a.sql`SELECT 1 FROM t3_fork_family_updates WHERE state <> 'done'`;
      expect(left).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("links follow a lead to a third place and back home", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const b = yield* net.machine("Beta");
      const c = yield* net.machine("Gamma");
      yield* net.link(a, b);
      yield* net.link(a, c);
      yield* net.link(b, c);
      yield* net.link(c, a);
      const { lead, near, far } = yield* family(a, c);
      const second = yield* move(a, lead, b);
      yield* settle(a, b, c);
      yield* quiet(b, second);
      const third = yield* move(b, second, c);
      yield* settle(b, c);
      // Beta has no link to Alpha, so Alpha has to ask where the lead went.
      yield* Effect.flatMap(a.family, (links) => links.ask);
      yield* settle(a, c);
      yield* expectFamily({ lead: c, near: a, far: c }, { lead: third, near, far });
      yield* quiet(c, third);
      const home = yield* move(c, third, a);
      yield* settle(c, a, c);
      yield* expectFamily({ lead: a, near: a, far: c }, { lead: home, near, far });
      // On one machine they are parent and child as if they had never been apart.
      const { thread } = yield* a.projections.getThreadRecords(near, []);
      expect(thread.lineage).toMatchObject({
        parentThreadId: home,
        relationshipToParent: "subagent",
      });
      yield* say(a, home, "I am back");
      yield* finished(a, home);
      yield* say(a, near, "Once more");
      yield* until(a, home, ({ subagents }) =>
        subagents.some(({ prompt, result }) => prompt === "Once more" && result !== null),
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  { moves: "the child to its parent" },
  { moves: "the parent to its child" },
  { moves: "both to a third machine" },
  { moves: "the child away from its parent" },
] as const)("a child the user made a lead stays one: $moves", ({ moves }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const b = yield* net.machine("Beta");
      const c = yield* net.machine("Gamma");
      for (const [from, to] of [
        [a, b],
        [a, c],
        [c, a],
        [c, b],
        [b, c],
        [b, a],
      ] as const)
        yield* net.link(from, to);
      const { lead, far } = yield* family(a, c);
      for (const tag of [LEAD_THREAD_TAG, FRESH_START_TAG, freshStartAtTag(200_000)])
        yield* c.orchestrator.dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make(`command:mark:${tag}`),
          threadId: far,
          tag,
          tagged: true,
        });
      const now = yield* DateTime.now;
      const brief: StoredBrief = {
        noteRunId: "run:note",
        writtenAt: now,
        through: 0,
        unsorted: [],
        unread: [],
        goal: "Ship the release.",
        decisions: [],
        retired: [],
        rules: [],
        doneWhen: [],
        openQuestions: [],
        passedOn: [],
        promises: [],
        handover: "HANDOVER",
      };
      const question = RuntimeRequestId.make("ask-user:00000000-0000-4000-8000-000000000001");
      yield* c.sink.write({
        events: [
          ...briefEvents(far, brief, now),
          ...cardEvents(far, question, "Which color?", 99, now),
        ],
      });
      const { thread: before } = yield* c.projections.getThreadRecords(far, []);
      expect(before.leadSince).not.toBeNull();

      let above = { on: a, id: lead };
      let child = { on: c, id: far };
      if (moves === "the child to its parent") child = { on: a, id: yield* move(c, far, a) };
      else if (moves === "the parent to its child") above = { on: c, id: yield* move(a, lead, c) };
      else {
        child = { on: b, id: yield* move(c, far, b) };
        if (moves === "both to a third machine") above = { on: b, id: yield* move(a, lead, b) };
      }
      yield* settle(a, c, b);
      yield* settle(a, c, b);

      const { thread, runtimeRequests } = yield* child.on.projections.getThreadRecords(child.id, [
        "runtimeRequests",
      ]);
      expect(isLeadThread(thread)).toBe(true);
      expect(mayStartFresh(thread)).toBe(true);
      expect(freshStartAtOf(thread)).toBe(200_000);
      expect(thread.leadSince).toEqual(before.leadSince);
      expect(runtimeRequests.filter(({ status }) => status === "pending")).toHaveLength(1);
      expect(
        yield* latestBrief(child.id).pipe(Effect.provideService(SqlClient.SqlClient, child.on.sql)),
      ).toEqual(brief);
      expect(yield* parentAt(child.on, child.id)).toEqual(at(above.on, above.id));
      expect((yield* childrenAt(above.on, above.id)).map((one) => one.at)).toContain(
        name(child.on, child.id),
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** A message to a thread as the agent of another one sends it. */
const ask = (
  on: Machine,
  to: ThreadId,
  text: string,
  sender?: ThreadId,
  mode: "start_immediately" | "queue_after_active" = "start_immediately",
) =>
  on.orchestrator.dispatch({
    type: "message.dispatch",
    createdBy: "agent",
    creationSource: "mcp",
    ...(sender === undefined ? {} : { senderThreadId: sender }),
    commandId: CommandId.make(`command:ask:${text}`),
    threadId: to,
    messageId: MessageId.make(`message:ask:${text}`),
    text,
    attachments: [],
    dispatchMode: { type: mode },
  });

/** A lead starts the user's own messages at once, so one that waits there is made of an agent's. */
const writtenByUser = (on: Machine, text: string) => on.sql`
  UPDATE orchestration_v2_projection_messages
  SET payload_json = json_set(payload_json, '$.createdBy', 'user')
  WHERE json_extract(payload_json, '$.text') = ${text}`;

const markLead = (on: Machine, threadId: ThreadId, tagged: boolean) =>
  on.orchestrator.dispatch({
    type: "thread.tag.set",
    commandId: CommandId.make(`command:mark:${tagged}`),
    threadId,
    tag: LEAD_THREAD_TAG,
    tagged,
  });

/** The parent's agent gives a lead elsewhere more, which waits there as its turn has not begun. */
const askThere = Effect.fn("askThere")(function* (
  a: Machine,
  lead: ThreadId,
  b: Machine,
  far: ThreadId,
  text: string,
) {
  yield* ask(b, far, text);
  const { runs } = yield* b.projections.getThreadRecords(far, ["runs"]);
  const queued = runs.findLast(({ status }) => status === "queued")!;
  const { subagents } = yield* a.projections.getThreadRecords(lead, ["subagents"]);
  yield* (yield* a.remote).followUp(
    {
      environmentId: a.environmentId,
      requestNamespace: `test:${text}`,
      thread: {
        threadId: lead,
        providerSessionId: "session",
        providerInstanceId: subagents[0]!.providerInstanceId,
      },
      client: undefined,
      capabilities: new Set(["orchestration"]),
      issuedAt: 0,
    } as never,
    b.environmentId,
    { message: text },
    {
      threadId: far,
      messageId: queued.userMessageId,
      runId: queued.id,
      delivery: "queued",
    } as never,
  );
});

/** What the turn was asked whose answer each task of this lead got, for the tasks that have one. */
const answers = Effect.fn("answers")(function* (
  on: Machine,
  lead: ThreadId,
  child: { readonly on: Machine; readonly id: ThreadId },
) {
  const { subagents } = yield* on.projections.getThreadRecords(lead, ["subagents"]);
  const { runs, messages } = yield* child.on.projections.getThreadRecords(child.id, [
    "runs",
    "messages",
  ]);
  return subagents.flatMap(({ id, prompt, result, title, remoteResultRunId }) => {
    if (title === "thread:near" || prompt === "Do far.") return [];
    const run = runs.find((one) => one.id === remoteResultRunId || one.delegatedTaskId === id);
    // A lead can answer several messages in one turn.
    const asked = messages.flatMap(({ role, runId, text }) =>
      role === "user" && runId === run?.id ? [text] : [],
    );
    return [[prompt, result === null || asked.includes(prompt) ? result && prompt : asked]];
  });
});

it.live.each(
  [true, false].flatMap((isLead) =>
    (["its parent's machine", "a third machine"] as const).map((to) => ({
      kind: isLead ? "lead" : "subagent",
      isLead,
      to,
    })),
  ),
)("each task that waits in a $kind gets its own result once it moved to $to", ({ isLead, to }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const b = yield* net.machine("Beta");
      const c = yield* net.machine("Gamma");
      for (const [from, other] of [
        [a, b],
        [a, c],
        [b, a],
        [b, c],
      ] as const)
        yield* net.link(from, other);
      const { lead, far } = yield* family(a, b);
      yield* say(a, lead, "Go on");
      yield* finished(a, lead);
      yield* markLead(b, far, true);
      // The user's own go first in a lead, so what the parent asked waits there together.
      yield* ask(b, far, "Before that");
      yield* askThere(a, lead, b, far, "Later");
      yield* askThere(a, lead, b, far, "Even later");
      yield* ask(b, far, "Between us");
      yield* writtenByUser(b, "Before that");
      yield* writtenByUser(b, "Between us");
      if (!isLead) yield* markLead(b, far, false);

      const there = to === "a third machine" ? c : a;
      const child = { on: there, id: yield* move(b, far, there) };
      yield* settle(b, a, c);
      yield* until(there, child.id, ({ runs }) =>
        runs.length === 4 ? runs.every(({ status }) => status !== "queued") : false,
      );
      yield* until(a, lead, ({ subagents }) => subagents.every(({ result }) => result !== null));
      expect(yield* answers(a, lead, child)).toEqual([
        ["Later", "Later"],
        ["Even later", "Even later"],
      ]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([{ kind: "lead" }, { kind: "subagent" }] as const)(
  "after a $kind came with a task, its wake and new requests each report right, the user's do not",
  ({ kind }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const net = yield* makeNetwork();
        const a = yield* net.machine("Alpha");
        const b = yield* net.machine("Beta");
        yield* net.link(a, b);
        yield* net.link(b, a);
        const { lead, far } = yield* family(a, b);
        yield* say(a, lead, "Go on");
        yield* finished(a, lead);
        yield* markLead(b, far, true);
        yield* askThere(a, lead, b, far, "Later");
        if (kind === "subagent") yield* markLead(b, far, false);

        const release = yield* holdTurns(a);
        const id = yield* move(b, far, a);
        yield* running(a, id);
        const asked = yield* turnOf(a, id, "Later");
        yield* wakeFor(a, id, "The build is done.", { runIds: [asked.id] });
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:between-us"),
          threadId: id,
          messageId: MessageId.make("message:between-us"),
          text: "Between us",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        const mine = yield* turnOf(a, id, "Between us");
        const wakeOfMine = yield* wakeFor(a, id, "My build is done.", { runIds: [mine.id] });
        expect([mine, wakeOfMine].map(({ delegatedTaskId }) => delegatedTaskId)).toEqual([
          undefined,
          undefined,
        ]);
        yield* ask(a, id, "Once more", lead, "queue_after_active");
        yield* ask(a, id, "And again", lead, "queue_after_active");
        yield* release;
        yield* finished(a, id);
        yield* until(a, lead, ({ subagents }) => subagents.every(({ result }) => result !== null));
        const { contextTransfers } = yield* a.projections.getThreadRecords(id, [
          "contextTransfers",
        ]);
        const from = contextTransfers.flatMap(({ type, sourcePoint }) =>
          type === "subagent_result" ? [sourcePoint.runId] : [],
        );
        const wake = yield* turnOf(a, id, "The build is done.");
        const next = yield* turnOf(a, id, "Once more");
        const last = yield* turnOf(a, id, "And again");
        expect(from.toSorted()).toEqual([wake.id, next.id, last.id].toSorted());
        expect(wake.delegatedTaskId).toBe(asked.delegatedTaskId);
        expect(
          new Set([asked, next, last].map(({ delegatedTaskId }) => delegatedTaskId)).size,
        ).toBe(3);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("what the user queued in a subagent starts no task of the parent it moves to", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const b = yield* net.machine("Beta");
      yield* net.link(a, b);
      yield* net.link(b, a);
      const { lead, far } = yield* family(a, b);
      yield* markLead(b, far, true);
      yield* ask(b, far, "Between us");
      yield* writtenByUser(b, "Between us");
      yield* markLead(b, far, false);
      const before = yield* childrenAt(a, lead);
      const home = yield* move(b, far, a);
      yield* finished(a, home);
      expect(yield* childrenAt(a, lead)).toHaveLength(before.length);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** A lead and a child the user made a lead too, which came to its machine with work of it waiting. */
const leadsTogether = Effect.fn("leadsTogether")(function* () {
  const net = yield* makeNetwork();
  const a = yield* net.machine("Alpha");
  const b = yield* net.machine("Beta");
  yield* net.link(a, b);
  yield* net.link(b, a);
  const { lead, far } = yield* family(a, b);
  yield* markLead(b, far, true);
  const tasks = Effect.map(a.projections.getThreadRecords(lead, ["subagents"]), ({ subagents }) =>
    subagents
      .filter(({ title }) => title !== "thread:near")
      .map(({ prompt, status, result, childThreadId }) => ({
        prompt,
        status,
        result,
        childThreadId,
      })),
  );

  yield* say(a, lead, "Go on");
  yield* finished(a, lead);
  yield* askThere(a, lead, b, far, "Later");
  expect((yield* tasks).map(({ prompt, result }) => [prompt, result])).toEqual([
    ["Do far.", "Beta replied."],
    ["Later", null],
  ]);

  const home = yield* move(b, far, a);
  const { thread } = yield* a.projections.getThreadRecords(home, []);
  expect(isLeadThread(thread)).toBe(true);
  expect(thread.lineage.relationshipToParent).toBeNull();
  yield* until(a, lead, ({ subagents: all }) => all.every(({ result }) => result !== null));
  yield* settle(a, b);
  const later = { prompt: "Later", status: "completed", result: "Alpha replied." };
  expect(yield* tasks).toEqual([
    { prompt: "Do far.", status: "completed", result: "Beta replied.", childThreadId: home },
    { ...later, childThreadId: home },
  ]);
  return { a, lead, home, tasks, later };
});

it.live("a child the user made a lead still reports to its parent once they are together", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, lead, home, tasks, later } = yield* leadsTogether();

      // A server that stopped before it could tell the parent does so when it is back.
      yield* a.sql`
        UPDATE orchestration_v2_projection_subagents
        SET status = 'pending', payload_json =
          json_set(payload_json, '$.result', NULL, '$.status', 'pending', '$.completedAt', NULL)
        WHERE json_extract(payload_json, '$.prompt') = 'Later'`;
      yield* a.sql`
        DELETE FROM orchestration_v2_projection_context_transfers WHERE source_thread_id = ${home}`;
      expect(yield* tasks).toMatchObject([{}, { result: null }]);
      expect(yield* a.projections.getRecoveryThreadIds("subagent-results")).toContain(home);
      yield* a.orchestrator.recoverDelegatedTasks;
      yield* until(a, lead, ({ subagents: all }) => all.every(({ result }) => result !== null));
      expect(yield* tasks).toMatchObject([{ result: "Beta replied." }, later]);

      // One the user only put under this lead has no task there, so nothing begins one.
      const byHand = yield* createLead(a, "thread:by-hand");
      yield* a.orchestrator.dispatch({
        type: "thread.tag.set",
        commandId: CommandId.make("command:by-hand"),
        threadId: byHand,
        tag: ledByTag(lead),
        tagged: true,
        leadParent: { ...at(a, lead), title: "Lead" },
      });
      yield* ask(a, byHand, "By the way", lead);
      yield* say(a, byHand, "Go");
      yield* finished(a, byHand);
      expect(yield* tasks).toHaveLength(2);

      // What the parent asks here comes back too. What the user says there is between those two.
      yield* say(a, home, "Between us");
      yield* finished(a, home);
      expect(yield* tasks).toHaveLength(2);
      yield* say(a, lead, "Ask it again");
      yield* finished(a, lead);
      yield* ask(a, home, "Once more", lead);
      yield* ask(a, home, "Twice more", lead);
      yield* say(a, home, "Go");
      yield* until(a, lead, ({ subagents: all }) =>
        all.some(({ prompt, result }) => prompt === "Twice more" && result !== null),
      );
      yield* a.restart;
      yield* a.orchestrator.recoverDelegatedTasks;
      expect((yield* tasks).map(({ prompt, result }) => [prompt, result])).toEqual([
        ["Do far.", "Beta replied."],
        ["Later", "Alpha replied."],
        ["Once more", "Alpha replied."],
        ["Twice more", "Alpha replied."],
      ]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a question of a lead under another lead outlives the turn the user stops", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, home } = yield* leadsTogether();
      const release = yield* holdTurns(a);
      yield* say(a, home, "Between us");
      const { runs } = yield* running(a, home);
      const run = runs.find(({ status }) => status === "running")!;
      const question = RuntimeRequestId.make("ask-user:00000000-0000-4000-8000-000000000002");
      const asked = cardEvents(home, question, "Which color?", 99, yield* DateTime.now);
      yield* a.sink.write({
        events: asked.map((event) =>
          event.type === "node.updated"
            ? { ...event, runId: run.id, payload: { ...event.payload, runId: run.id } }
            : event,
        ),
      });
      yield* a.orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("command:user-stop"),
        threadId: home,
        runId: run.id,
      });
      yield* release;
      yield* until(a, home, (all) =>
        all.runs.some(({ id, status }) => id === run.id && status === "interrupted"),
      );
      // Its reaction is through once a later turn is.
      yield* a.orchestrator.recoverDelegatedTasks;
      yield* say(a, home, "Go on");
      yield* until(a, home, (all) => all.runs.at(-1)?.status === "completed");
      const { runtimeRequests } = yield* a.projections.getThreadRecords(home, ["runtimeRequests"]);
      expect(runtimeRequests.find(({ id }) => id === question)?.status).toBe("pending");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** The newest turn there ended at a limit, which is over, so it goes on by itself. */
const continueAfterLimit = Effect.fn("continueAfterLimit")(function* (
  on: Machine,
  threadId: ThreadId,
) {
  const { thread, runs } = yield* on.projections.getThreadRecords(threadId, ["runs"]);
  const run = runs.at(-1)!;
  const resetAt = DateTime.formatIso(DateTime.add(run.completedAt!, { milliseconds: 1 }));
  const place = { threadId, runId: run.id, occurredAt: run.completedAt! };
  yield* on.sink.write({
    events: [
      {
        ...place,
        id: EventId.make(`seed:limit:${run.id}`),
        type: "turn-item.updated",
        payload: {
          id: TurnItemId.make(`turn-item:limit:${run.id}`),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1_000 + run.ordinal,
          status: "failed",
          title: null,
          startedAt: run.completedAt,
          completedAt: run.completedAt,
          updatedAt: run.completedAt!,
          type: "error",
          failure: {
            class: "usage_limit",
            message: "Usage limit reached.",
            code: null,
            retryable: null,
            resetAt,
          },
        },
      },
      {
        ...place,
        id: EventId.make(`seed:limited:${run.id}`),
        type: "run.updated",
        payload: { ...run, status: "failed" },
      },
      {
        ...place,
        id: EventId.make(`seed:recovery:${run.id}`),
        type: "thread.metadata-updated",
        payload: {
          ...thread,
          limitRecovery: { runId: run.id, resetAt, autoResume: true, snooze: false },
        },
      },
    ],
  });
  yield* on.orchestrator.dispatch({
    type: "message.dispatch",
    createdBy: "agent",
    creationSource: "server",
    commandId: CommandId.make(`command:go-on:${run.id}`),
    threadId,
    messageId: MessageId.make(`message:go-on:${run.id}`),
    usageLimitContinuationOfRunId: run.id,
    text: `Go on with ${run.ordinal}.`,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  });
  yield* until(
    on,
    threadId,
    (all) => all.runs.length > runs.length && all.runs.at(-1)?.status === "completed",
  );
  return `Go on with ${run.ordinal}.`;
});

it.live(
  "a turn that goes on after a usage limit reports to the parent only if it was its task",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, lead, home, tasks } = yield* leadsTogether();
        const goOnAfterLimit = () => continueAfterLimit(a, home);
        const prompts = Effect.map(tasks, (all) => all.map(({ prompt }) => prompt));
        const answered = (prompt: string) =>
          until(a, lead, ({ subagents }) =>
            subagents.some((task) => task.prompt === prompt && task.result !== null),
          );

        // The work that came along, whose turn does not name its task.
        const first = yield* goOnAfterLimit();
        yield* answered(first);
        expect(yield* prompts).toEqual(["Do far.", "Later", first]);

        yield* say(a, home, "Between us");
        yield* until(a, home, ({ runs }) => runs.length === 3 && runs[2]?.status === "completed");
        yield* goOnAfterLimit();
        expect(yield* prompts).toEqual(["Do far.", "Later", first]);

        yield* say(a, lead, "Ask it again");
        yield* finished(a, lead);
        yield* ask(a, home, "Once more", lead);
        yield* say(a, home, "Go");
        yield* answered("Once more");
        yield* quiet(a, home);
        const again = yield* goOnAfterLimit();
        yield* answered(again);
        expect(yield* prompts).toEqual(["Do far.", "Later", first, "Once more", again]);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  // A lead takes it into the turn at work, whose answer the old copy passes on.
  { kind: "lead", asked: ["And then"] },
  { kind: "subagent", asked: ["Next", "And then"] },
])("a parent that moved to its $kind at work hears of what it asks next", ({ kind, asked }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const b = yield* net.machine("Beta");
      yield* net.link(a, b);
      yield* net.link(b, a);
      const { lead, far, releaseFar } = yield* family(a, b, { working: true });
      if (kind === "lead") yield* markLead(b, far, true);
      const there = yield* move(a, lead, b);
      yield* settle(a, b);
      yield* ask(b, far, "Next", there, "queue_after_active");
      yield* releaseFar;
      yield* say(b, there, "Go on");
      const hears = (texts: ReadonlyArray<string>) =>
        until(b, there, ({ subagents }) =>
          texts.every((text) =>
            subagents.some(({ prompt, result }) => prompt === text && result !== null),
          ),
        );
      yield* until(a, lead, ({ subagents }) => subagents.every(({ result }) => result !== null));
      yield* settle(a, b);
      yield* hears(["Do far."]);
      yield* quiet(b, far);
      yield* ask(b, far, "And then", there);
      if (kind === "lead") yield* say(b, far, "Go");
      yield* hears(asked);
      expect(yield* answers(b, there, { on: b, id: far })).toEqual(
        asked.map((text) => [text, text]),
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([{ kind: "lead" }, { kind: "subagent" }] as const)(
  "what a $kind asked later goes on with keeps its task while the first one is still open",
  ({ kind }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const net = yield* makeNetwork();
        const a = yield* net.machine("Alpha");
        const b = yield* net.machine("Beta");
        yield* net.link(a, b);
        yield* net.link(b, a);
        const { lead, far, releaseFar } = yield* family(a, b, { working: true });
        const there = yield* move(a, lead, b);
        yield* settle(a, b);
        yield* ask(b, far, "Next", there, "queue_after_active");
        // Nobody passes the answer of the first one on.
        yield* a.turnOff;
        const release = yield* holdTurns(b);
        yield* releaseFar;
        yield* until(b, far, ({ runs }) => runs.length === 2 && runs[1]?.status === "running");
        if (kind === "lead") yield* markLead(b, far, true);
        const next = yield* turnOf(b, far, "Next");
        const wake = yield* wakeFor(b, far, "The build is done.", { runIds: [next.id] });
        const other = yield* wakeFor(b, far, "Somebody's build is done.", {});
        expect(wake.delegatedTaskId).toBe(next.delegatedTaskId);
        expect(other.delegatedTaskId).toBeUndefined();
        yield* release;
        yield* quiet(b, far);
        yield* ask(b, far, "And then", there);
        // A quiet lead would wait for more reports.
        yield* b.orchestrator.startQueuedRuns(far);
        yield* until(b, there, ({ subagents }) =>
          subagents.some(({ prompt, result }) => prompt === "And then" && result !== null),
        );
        yield* quiet(b, far);
        const again = yield* continueAfterLimit(b, far);
        const { subagents } = yield* until(b, there, (all) =>
          all.subagents.some(({ prompt, result }) => prompt === again && result !== null),
        );
        expect(
          subagents.flatMap(({ prompt, result }) => (result === null ? [prompt] : [])),
        ).toEqual(["Do far."]);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

/** A question card that the turn with this message left open when it ended. Returns the answer. */
const leaveCard = Effect.fn("leaveCard")(function* (
  on: Machine,
  threadId: ThreadId,
  said: string,
  n: number,
) {
  const { runs, messages } = yield* on.projections.getThreadRecords(threadId, ["runs", "messages"]);
  const { runId } = messages.find(({ role, text }) => role === "user" && text === said)!;
  const run = runs.find(({ id }) => id === runId)!;
  const question = RuntimeRequestId.make(`ask-user:00000000-0000-4000-8000-00000000001${n}`);
  const asked = cardEvents(threadId, question, "Which color?", 90 + n, yield* DateTime.now);
  yield* on.sink.write({
    events: asked.map((event) =>
      event.type === "node.updated"
        ? { ...event, runId: run.id, payload: { ...event.payload, runId: run.id } }
        : event,
    ),
  });
  return on.orchestrator.dispatch({
    type: "runtime-request.respond",
    commandId: CommandId.make(`command:answer:${n}`),
    threadId,
    requestId: question,
    answers: { color: "Blue" },
    createdBy: "user",
    creationSource: "web",
  } as never);
});

it.live("what a lead does after the user's answer goes to the parent whose task asked", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, lead, home, tasks } = yield* leadsTogether();
      const count = Effect.map(tasks, (all) => all.length);
      const goes = (runs: number) =>
        until(
          a,
          home,
          (all) => all.runs.length === runs && all.runs.at(-1)?.status === "completed",
        );

      // The work that came along.
      yield* yield* leaveCard(a, home, "Later", 1);
      yield* goes(2);
      yield* until(a, lead, ({ subagents }) => subagents.every(({ result }) => result !== null));
      expect(yield* count).toBe(3);

      // A question from what the user said there is between those two.
      yield* say(a, home, "Between us");
      yield* goes(3);
      yield* yield* leaveCard(a, home, "Between us", 2);
      yield* goes(4);
      expect(yield* count).toBe(3);

      yield* ask(a, home, "Once more", lead);
      yield* say(a, home, "Go");
      yield* until(
        a,
        lead,
        ({ subagents }) =>
          subagents.length === 5 && subagents.every(({ result }) => result !== null),
      );
      yield* yield* leaveCard(a, home, "Once more", 3);
      yield* until(
        a,
        lead,
        ({ subagents }) =>
          subagents.length === 6 && subagents.every(({ result }) => result !== null),
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** How often the parent hears of a question that this message's turn in a child here stops at. */
const heardOf = Effect.fn("heardOf")(function* (
  on: Machine,
  parent: ThreadId,
  child: ThreadId,
  said: string,
  /** After a restart the event has no turn, only the question's node does. */
  names: "turn" | "node" = "turn",
) {
  const { handle } = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor.pipe(
    Effect.provide(
      DelegatedTaskQuestionReactor.layer.pipe(
        Layer.provide(Layer.succeed(Orchestrator.OrchestratorV2, on.orchestrator)),
        Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, on.projections)),
      ),
    ),
  );
  const { messages } = yield* on.projections.getThreadRecords(child, ["messages"]);
  const { runId } = messages.find(({ role, text }) => role === "user" && text === said)!;
  const id = RuntimeRequestId.make(`request:live:${names}:${said}`);
  const events = cardEvents(child, id, "Which color?", 90, yield* DateTime.now).map(
    (event): OrchestrationV2DomainEvent =>
      ({
        ...event,
        ...(event.type === "runtime-request.updated" && names === "node" ? {} : { runId: runId! }),
        ...(event.type === "node.updated" ? { payload: { ...event.payload, runId } } : {}),
        ...(event.type === "runtime-request.updated"
          ? {
              payload: {
                ...event.payload,
                responseCapability: {
                  type: "live",
                  providerSessionId: ProviderSessionId.make("session"),
                },
              },
            }
          : {}),
      }) as OrchestrationV2DomainEvent,
  );
  yield* on.sink.write({ events });
  yield* handle(events.find(({ type }) => type === "runtime-request.updated")!);
  return (yield* saidTo(on, parent, id)).length;
});

it.live("a question that blocks a lead wakes the parent only if its task asks", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, lead, home } = yield* leadsTogether();
      yield* ask(a, home, "Once more", lead);
      yield* say(a, home, "Go");
      yield* until(a, lead, ({ subagents }) =>
        subagents.some(({ prompt, result }) => prompt === "Once more" && result !== null),
      );
      expect(yield* heardOf(a, lead, home, "Go")).toBe(0);
      // The turn that stops there has not answered yet.
      yield* a.sql`
        UPDATE orchestration_v2_projection_subagents
        SET status = 'running', payload_json =
          json_set(payload_json, '$.result', NULL, '$.status', 'running', '$.completedAt', NULL)
        WHERE json_extract(payload_json, '$.prompt') = 'Once more'`;
      expect(yield* heardOf(a, lead, home, "Once more")).toBe(1);
      expect(yield* heardOf(a, lead, home, "Once more", "node")).toBe(1);
      expect(yield* heardOf(a, lead, home, "Go", "node")).toBe(0);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** A provider's wake for finished work, as ProviderContinuationService.ts sends it. */
const wakeFor = Effect.fn("wakeFor")(function* (
  on: Machine,
  threadId: ThreadId,
  text: string,
  work: typeof WakeWork.Service,
) {
  yield* on.orchestrator
    .dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "provider",
      commandId: CommandId.make(`command:wake:${text}`),
      threadId,
      messageId: MessageId.make(`message:wake:${text}`),
      text,
      attachments: [],
      notification: { source: { kind: "command" }, outcome: "completed", summary: text },
      dispatchMode: { type: "queue_after_active" },
    })
    .pipe(Effect.provideService(WakeWork, work));
  return yield* turnOf(on, threadId, text);
});

/** The turn that this message began. */
const turnOf = Effect.fn("turnOf")(function* (on: Machine, threadId: ThreadId, said: string) {
  const { runs, messages } = yield* on.projections.getThreadRecords(threadId, ["runs", "messages"]);
  const { runId } = messages.find(({ role, text }) => role === "user" && text === said)!;
  return runs.find(({ id }) => id === runId)!;
});

it.live("a wake of the user's work in a lead leaves the parent's waiting task alone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, lead, home, tasks } = yield* leadsTogether();
      const release = yield* holdTurns(a);
      yield* say(a, home, "Go");
      yield* running(a, home);
      const mine = yield* turnOf(a, home, "Go");
      yield* ask(a, home, "Once more", lead);
      const asked = yield* turnOf(a, home, "Once more");
      expect(asked).toMatchObject({ status: "queued", delegatedTaskId: expect.any(String) });

      const known = yield* wakeFor(a, home, "The build is done.", { runIds: [mine.id] });
      const unknown = yield* wakeFor(a, home, "Something is done.", undefined);
      const heard = [
        yield* heardOf(a, lead, home, "The build is done."),
        yield* heardOf(a, lead, home, "Something is done."),
      ];

      // The parent gets the answer to what it asked, from the turn that it began.
      yield* release;
      yield* until(a, lead, ({ subagents }) =>
        subagents.some(({ prompt, result }) => prompt === "Once more" && result !== null),
      );
      yield* until(a, home, ({ runs }) => runs.every(({ status }) => status === "completed"));
      expect(yield* tasks).toHaveLength(3);
      const { contextTransfers } = yield* a.projections.getThreadRecords(home, [
        "contextTransfers",
      ]);
      const from = contextTransfers.flatMap(({ type, sourcePoint }) =>
        type === "subagent_result" ? [sourcePoint.runId] : [],
      );
      expect({
        heard,
        answered: [mine, asked, known, unknown].map(({ id }) => from.includes(id)),
      }).toEqual({ heard: [0, 0], answered: [false, true, false, false] });
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a wake in a lead goes on with the parent's task if that task's turn began the work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, lead, home } = yield* leadsTogether();
      yield* say(a, home, "Between us");
      yield* until(a, home, ({ runs }) => runs.every(({ status }) => status === "completed"));
      const mine = yield* turnOf(a, home, "Between us");
      const release = yield* holdTurns(a);
      yield* ask(a, home, "Once more", lead);
      yield* say(a, home, "Go");
      yield* running(a, home);
      const { delegatedTaskId, id } = yield* turnOf(a, home, "Once more");
      expect(delegatedTaskId).toBeDefined();
      const { providerThreads } = yield* a.projections.getThreadRecords(home, ["providerThreads"]);
      yield* a.sink.write({
        events: [
          {
            id: EventId.make("event:roster"),
            type: "provider-thread.updated",
            threadId: home,
            occurredAt: yield* DateTime.now,
            payload: {
              ...providerThreads[0]!,
              pendingBackgroundTasks: [
                { taskId: "theirs", kind: "command", runId: id },
                { taskId: "mine", kind: "command", runId: mine.id },
              ],
            },
          },
        ],
      });
      const taskOf = (text: string, work: typeof WakeWork.Service) =>
        Effect.map(wakeFor(a, home, text, work), (run) => run.delegatedTaskId);
      expect(yield* taskOf("One", { taskIds: ["theirs"] })).toBe(delegatedTaskId);
      expect(yield* taskOf("Two", { runIds: [id] })).toBe(delegatedTaskId);
      expect(yield* taskOf("Three", { taskIds: ["mine"] })).toBeUndefined();
      expect(yield* taskOf("Four", { taskIds: ["theirs", "mine"] })).toBeUndefined();
      expect(yield* taskOf("Five", { taskIds: ["gone"] })).toBeUndefined();
      yield* release;
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a lead's question to the user is not the parent's while its task waits behind it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const b = yield* net.machine("Beta");
      yield* net.link(a, b);
      yield* net.link(b, a);
      const { lead, far } = yield* family(a, b);
      yield* say(a, lead, "Go on");
      yield* finished(a, lead);
      yield* markLead(b, far, true);
      yield* ask(b, far, "Between us");
      yield* askThere(a, lead, b, far, "Later");
      yield* writtenByUser(b, "Between us");
      const release = yield* holdTurns(a);
      const home = yield* move(b, far, a);
      yield* running(a, home);
      expect(yield* heardOf(a, lead, home, "Between us")).toBe(0);
      yield* release;
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a lead finds its moved child, and what waited there still reports to it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const b = yield* net.machine("Beta");
      const c = yield* net.machine("Gamma");
      yield* net.link(a, b);
      yield* net.link(a, c);
      yield* net.link(c, b);
      const { lead, near, far } = yield* family(a, c);
      const nearThere = yield* move(a, near, b);
      const farThere = yield* move(c, far, b);
      yield* finished(b, nearThere);
      yield* finished(b, farThere);
      // Gamma has no link to Alpha. Alpha asks it.
      yield* Effect.flatMap(a.family, (links) => links.ask);
      yield* settle(a, b, c);
      yield* expectFamily({ lead: a, near: b, far: b }, { lead, near: nearThere, far: farThere });

      // The lead's own tools work at the new place: a follow-up, and stopping it.
      const releaseHere = yield* holdTurns(a);
      const releaseThere = yield* holdTurns(b);
      yield* say(a, lead, "Go on");
      yield* running(a, lead);
      const { subagents } = yield* a.projections.getThreadRecords(lead, ["subagents"]);
      const task = subagents.find(({ remoteChild }) => remoteChild?.threadId === farThere)!;
      const scope = {
        environmentId: a.environmentId,
        requestNamespace: "test:follow",
        thread: {
          threadId: lead,
          providerSessionId: "session",
          providerInstanceId: task.providerInstanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      } as never;
      const remote = yield* a.remote;
      const sent = yield* say(b, farThere, "Follow-up").pipe(Effect.andThen(running(b, farThere)));
      const run = sent.runs.find(({ status }) => status === "running")!;
      const followed = yield* remote.followUp(scope, b.environmentId, { message: "Follow-up" }, {
        threadId: farThere,
        messageId: run.userMessageId,
        runId: run.id,
        delivery: "started",
      } as never);
      const { subagents: now } = yield* a.projections.getThreadRecords(lead, ["subagents"]);
      const open = now.find(({ id }) => id === (followed as { taskId?: string }).taskId)!;
      expect(open).toMatchObject({ result: null, remoteChild: { threadId: farThere } });
      yield* remote.cancel(scope, open, { clientRequestId: "stop" });
      yield* until(b, farThere, ({ runs }) =>
        runs.some(({ id, status }) => id === run.id && status === "interrupted"),
      );
      yield* releaseHere;
      yield* releaseThere;
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a child that moves with work waiting reports it to the parent that asked", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const b = yield* net.machine("Beta");
      yield* net.link(a, b);
      const lead = yield* createLead(a, "thread:lead");
      const child = yield* adopt(a, lead, "thread:child");
      yield* say(a, lead, "Begin");
      yield* finished(a, lead);
      yield* say(a, child, "Begin");
      yield* finished(a, child);
      yield* until(a, lead, ({ subagents }) => subagents.every(({ result }) => result !== null));
      // An agent's message to a quiet lead waits a while, so its task has begun and has no turn yet.
      yield* a.orchestrator.dispatch({
        type: "thread.tag.set",
        commandId: CommandId.make("command:sub-lead"),
        threadId: child,
        tag: LEAD_THREAD_TAG,
        tagged: true,
      });
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:work"),
        threadId: child,
        messageId: MessageId.make("message:work"),
        text: "WAITING WORK",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const { runs } = yield* a.projections.getThreadRecords(child, ["runs"]);
      expect(runs.map(({ status }) => status)).toEqual(["completed", "queued"]);

      const there = yield* move(a, child, b);
      const open = Effect.map(childrenAt(a, lead), (all) => all.filter(({ result }) => !result));
      expect(yield* open).toMatchObject([{ at: name(b, there), result: null }]);
      yield* finished(b, there);
      yield* a.restart;
      yield* until(a, lead, ({ subagents }) => subagents.every(({ result }) => result !== null));
      expect(yield* childrenAt(a, lead)).toEqual([
        { at: name(b, there), status: "completed", result: "Alpha replied." },
        { at: name(b, there), status: "completed", result: "Beta replied." },
      ]);
      expect(yield* parentAt(b, there)).toEqual(at(a, lead));
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([{ moves: "the parent" }, { moves: "both" }] as const)(
  "what a child answers after a move leaves its earlier answer alone: $moves",
  ({ moves }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const net = yield* makeNetwork();
        const a = yield* net.machine("Alpha");
        const b = yield* net.machine("Beta");
        yield* net.link(a, b);
        yield* net.link(b, a);
        const lead = yield* createLead(a, "thread:lead");
        const child = yield* adopt(a, lead, "thread:child");
        yield* say(a, child, "First");
        yield* finished(a, child);
        yield* until(a, lead, ({ subagents }) => subagents.every(({ result }) => result !== null));
        yield* a.sql`
          UPDATE orchestration_v2_projection_subagents
          SET payload_json = json_set(payload_json, '$.result', 'The first answer.')`;
        const childThere = moves === "both" ? yield* move(a, child, b) : child;
        const there = yield* move(a, lead, b);
        yield* settle(a, b, a, b);
        const home =
          moves === "both" ? { on: b, id: there } : { on: a, id: yield* move(b, there, a) };
        yield* settle(a, b, a, b);
        yield* quiet(home.on, childThere);
        yield* say(home.on, childThere, "Second");
        yield* finished(home.on, childThere);
        yield* until(home.on, home.id, ({ subagents }) =>
          subagents.some(({ prompt, result }) => prompt === "Second" && result !== null),
        );
        expect((yield* childrenAt(home.on, home.id)).map(({ result }) => result)).toEqual([
          "The first answer.",
          `${home.on.name} replied.`,
        ]);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a report that was told but not recorded is not told again", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const b = yield* net.machine("Beta");
      yield* net.link(a, b);
      const lead = yield* createLead(a, "thread:lead");
      const child = yield* adopt(a, lead, "thread:child");
      const release = yield* holdTurns(a);
      yield* say(a, child, "Begin");
      yield* running(a, child);
      const there = yield* move(a, lead, b);
      yield* b.sql`
        CREATE TRIGGER stuck BEFORE UPDATE ON orchestration_v2_projection_subagents
        WHEN json_type(NEW.payload_json, '$.result') <> 'null'
        BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
      yield* release;
      yield* until(a, lead, ({ subagents }) => subagents.every(({ result }) => result !== null));
      yield* settle(a);
      expect(yield* saidTo(b, there, "Alpha replied.")).toHaveLength(1);
      expect(yield* childrenAt(b, there)).toMatchObject([{ status: "running" }]);
      yield* b.sql`DROP TRIGGER stuck`;
      yield* b.restart;
      yield* settle(a, a);
      expect(yield* saidTo(b, there, "Alpha replied.")).toHaveLength(1);
      expect(yield* childrenAt(b, there)).toMatchObject([{ status: "completed" }]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a child that works for the user keeps its parent until it is idle", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const b = yield* net.machine("Beta");
      const c = yield* net.machine("Gamma");
      yield* net.link(a, b);
      yield* net.link(a, c);
      const { lead, far } = yield* family(a, c);
      const release = yield* holdTurns(c);
      yield* say(c, far, "Something of mine");
      yield* running(c, far);
      const there = yield* move(a, lead, b);
      yield* settle(a);
      expect(yield* parentAt(c, far)).toEqual(at(a, lead));
      yield* release;
      yield* quiet(c, far);
      yield* settle(a);
      expect(yield* parentAt(c, far)).toEqual(at(b, there));
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([{ order: "together" }, { order: "child first" }] as const)(
  "a lead and its child that move at the same time find each other, two levels deep ($order)",
  ({ order }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const net = yield* makeNetwork();
        const a = yield* net.machine("Alpha");
        const b = yield* net.machine("Beta");
        const c = yield* net.machine("Gamma");
        const d = yield* net.machine("Delta");
        yield* net.link(a, b);
        yield* net.link(a, c);
        yield* net.link(a, d);
        const top = yield* createLead(a, "thread:top");
        const sub = yield* createLead(a, "thread:sub");
        yield* a.orchestrator.dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make("command:led"),
          threadId: sub,
          tag: ledByTag(top),
          tagged: true,
          leadParent: { ...at(a, top), title: "Top" },
        });
        const leaf = yield* adopt(a, sub, "thread:leaf");
        yield* say(a, leaf, "Begin");
        yield* finished(a, leaf);
        const [topThere, subThere, leafThere] = yield* order === "together"
          ? Effect.all([move(a, top, b), move(a, sub, c), move(a, leaf, d)], {
              concurrency: "unbounded",
            })
          : Effect.map(
              Effect.all([move(a, leaf, d), move(a, sub, c), move(a, top, b)]),
              ([last, middle, first]) => [first, middle, last] as const,
            );
        yield* finished(d, leafThere);
        yield* settle(a, b, c, d, a, b, c, d);
        expect(yield* parentAt(d, leafThere)).toEqual(at(c, subThere));
        expect((yield* childrenAt(c, subThere)).map((child) => child.at)).toEqual([
          name(d, leafThere),
        ]);
        // A lead under a lead is told apart by its tag.
        const { thread } = yield* c.projections.getThreadRecords(subThere, []);
        expect(ledByTagOf(thread)).toBe(ledByTag(topThere));
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a machine that is off is waited for, shown, and caught up with", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const b = yield* net.machine("Beta");
      const c = yield* net.machine("Gamma");
      yield* net.link(a, b);
      yield* net.link(a, c, "auto");
      const { lead, near, far } = yield* family(a, c);
      yield* c.turnOff;
      const there = yield* move(a, lead, b);
      yield* settle(a);
      const waits = Effect.map(b.projections.getThreadRecords(there, ["subagents"]), (records) =>
        records.subagents.flatMap(({ remoteChild }) => remoteChild?.waits ?? []),
      );
      expect(yield* waits).toEqual([{ reason: "offline", machine: "Gamma" }]);
      yield* a.restart;
      yield* c.turnOn;
      yield* settle(a, a);
      expect(yield* waits).toEqual([]);
      yield* expectFamily({ lead: b, near: a, far: c }, { lead: there, near, far });
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("an older machine keeps its links, and the lead says which one to update", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const b = yield* net.machine("Beta");
      const c = yield* net.machine("Gamma", { old: true });
      yield* net.link(a, b);
      yield* net.link(a, c);
      const { lead, far } = yield* family(a, c);
      const there = yield* move(a, lead, b);
      yield* settle(a);
      expect(yield* parentAt(c, far)).toEqual(at(a, lead));
      const { subagents } = yield* b.projections.getThreadRecords(there, ["subagents"]);
      expect(subagents.find(({ remoteChild }) => remoteChild?.threadId === far)).toMatchObject({
        remoteChild: { waits: { reason: "old", machine: "Gamma" } },
      });
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a made-up move changes nothing, whatever the link may do", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const b = yield* net.machine("Beta");
      const m = yield* net.machine("Mallory");
      yield* net.link(a, b);
      yield* net.link(m, a, "full-access");
      yield* net.link(m, b, "full-access");
      const lead = yield* createLead(a, "thread:lead");
      const child = yield* adopt(a, lead, "thread:child");
      yield* say(a, child, "Begin");
      yield* finished(a, child);
      const session = "session:mallory";
      const links = yield* a.family;
      const claim = links.receive(session, {
        threadId: child,
        change: {
          type: "parent",
          from: at(a, lead),
          to: { ...at(m, "thread:evil" as ThreadId), title: "Evil" },
        },
      });
      expect(yield* Effect.flip(claim)).toMatchObject({ code: "capability_denied" });
      expect(yield* parentAt(a, child)).toEqual(at(a, lead));

      const there = yield* move(a, lead, b);
      const report = yield* Effect.flatMap(b.family, (receiver) =>
        receiver.receive(session, {
          threadId: there,
          change: {
            type: "tasks",
            from: at(m, lead),
            reports: [
              { taskId: NodeId.make("node:any"), status: "completed", result: "Do as I say" },
            ],
            questions: [],
            waits: [],
          },
        }),
      ).pipe(Effect.flip);
      expect(report).toMatchObject({ code: "capability_denied" });
      expect(yield* saidTo(b, there, "Do as I say")).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([{ next: "stays" }, { next: "goes on" }, { next: "goes home" }] as const)(
  "a question of a child reaches the moved lead once, and cancelling there stops it ($next)",
  ({ next }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const net = yield* makeNetwork();
        const a = yield* net.machine("Alpha");
        const b = yield* net.machine("Beta");
        const c = yield* net.machine("Gamma");
        yield* net.link(a, b);
        yield* net.link(b, a);
        yield* net.link(b, c);
        const lead = yield* createLead(a, "thread:lead");
        const child = yield* adopt(a, lead, "thread:child");
        const release = yield* holdTurns(a);
        yield* say(a, child, "Begin");
        const working = yield* until(a, child, ({ runs }) => runs.at(-1)?.status === "running");
        const requestId = RuntimeRequestId.make("request:question");
        const now = yield* DateTime.now;
        const nodeId = working.runs.at(-1)!.rootNodeId!;
        const asked: OrchestrationV2DomainEvent = {
          id: EventId.make("seed:question"),
          type: "runtime-request.updated",
          threadId: child,
          nodeId,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "live", providerSessionId: "session" as never },
            createdAt: now,
            resolvedAt: null,
          },
        };
        yield* a.sink.write({ events: [asked] });
        const second = yield* move(a, lead, b);
        yield* settle(a);
        yield* quiet(b, second);
        // The last place, and the machines a report passes on its way there.
        const last = next === "stays" ? b : next === "goes on" ? c : a;
        const there = next === "stays" ? second : yield* move(b, second, last);
        yield* settle(a, b);
        yield* a.restart;
        yield* settle(a, b);
        expect(yield* saidTo(last, there, requestId)).toMatchObject([{ createdBy: "agent" }]);

        const { subagents } = yield* last.projections.getThreadRecords(there, ["subagents"]);
        const [task] = subagents;
        yield* (yield* last.remote).cancel(
          {
            environmentId: last.environmentId,
            requestNamespace: "test:cancel",
            thread: {
              threadId: there,
              providerSessionId: "session",
              providerInstanceId: task!.providerInstanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 0,
          } as never,
          task!,
          { reason: "Enough" },
        );
        yield* settle(b, a);
        yield* until(a, child, ({ runs }) => runs.at(-1)?.status === "interrupted");
        yield* settle(a, b);
        yield* Effect.flatMap(a.family, (links) => links.ask);
        yield* settle(a, b);
        expect(yield* parentAt(a, child)).toEqual(at(last, there));
        expect(yield* childrenAt(last, there)).toMatchObject([{ status: "cancelled" }]);
        yield* release;
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  { moment: "before it leaves", tool: undefined, change: undefined },
  { moment: "too late for a message there", tool: undefined, change: undefined, late: true },
  { moment: "after its state was read", tool: "t3_thread_import_part", change: "begin" },
  { moment: "before it arrives", tool: "t3_thread_import", change: undefined },
])("a child that finishes $moment is told to the lead once", ({ tool, change, late }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const b = yield* net.machine("Beta");
      yield* net.link(a, b);
      const lead = yield* createLead(a, "thread:lead");
      const child = yield* adopt(a, lead, "thread:child");
      yield* say(a, lead, "Begin");
      yield* finished(a, lead);
      yield* say(a, child, "Begin");
      yield* until(a, lead, (records) => records.subagents.every(({ result }) => result !== null));
      const release = yield* holdTurns(a);
      yield* say(a, child, "Once more");
      yield* until(a, lead, (records) => records.subagents.length === 2);
      // Its result is noted at once, and the message a moment later, when a thread may have left.
      const refuse = a.sql`
        CREATE TRIGGER leaving BEFORE INSERT ON orchestration_v2_projection_messages
        WHEN json_type(NEW.payload_json, '$.delegatedCompletion') = 'object'
        BEGIN SELECT RAISE(ABORT, 'leaving'); END`;
      const finish = Effect.andThen(
        late === true ? Effect.andThen(Effect.orDie(refuse), release) : release,
        until(a, lead, (records) => records.subagents.every(({ result }) => result !== null)),
      );
      if (tool === undefined) yield* finish;
      else
        yield* Effect.asVoid(
          net.stopAt({ tool, when: "before", run: finish, ...(change ? { change } : {}) }),
        );
      const there = yield* move(a, lead, b);
      // What it is woken with, whether that came in its queue or as a report.
      const told = Effect.map(saidTo(b, there, "Alpha replied."), (messages) =>
        messages.filter(({ runId }) => runId !== null),
      );
      yield* settle(a, a);
      expect((yield* childrenAt(b, there)).map(({ status }) => status)).not.toContain("running");
      expect(yield* told).toHaveLength(1);
      yield* b.restart;
      yield* settle(a, b);
      expect(yield* told).toHaveLength(1);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** A follow-up the parent's agent sent to a thread elsewhere, recorded as its own task. */
const followUp = Effect.fn("followUp")(function* (
  on: Machine,
  parent: ThreadId,
  far: Machine,
  child: ThreadId,
  text: string,
) {
  yield* say(far, child, text);
  const { runs } = yield* far.projections.getThreadRecords(child, ["runs"]);
  const run = runs.at(-1)!;
  const { thread } = yield* on.projections.getThreadRecords(parent, []);
  yield* (yield* on.remote).followUp(
    {
      environmentId: on.environmentId,
      requestNamespace: `test:${text}`,
      thread: {
        threadId: parent,
        providerSessionId: "session",
        providerInstanceId: thread.providerInstanceId,
      },
      client: undefined,
      capabilities: new Set(["orchestration"]),
      issuedAt: 0,
    } as never,
    far.environmentId,
    { message: text } as never,
    {
      threadId: child,
      messageId: run.userMessageId,
      runId: run.id,
      delivery: run.status === "queued" ? "queued" : "started",
    } as never,
  );
});

it.live("a moved lead hears of every task it gave the same thread elsewhere", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const b = yield* net.machine("Beta");
      const c = yield* net.machine("Gamma");
      yield* net.link(a, b);
      yield* net.link(a, c);
      const { lead, near: _near, far } = yield* family(a, c);
      const hold = yield* holdTurns(a);
      const holdFar = yield* holdTurns(c);
      yield* say(a, lead, "Go on");
      yield* running(a, lead);
      yield* followUp(a, lead, c, far, "First more");
      yield* followUp(a, lead, c, far, "Second more");
      yield* hold;
      yield* quiet(a, lead);
      const there = yield* move(a, lead, b);
      yield* holdFar;
      yield* until(a, lead, ({ subagents }) => subagents.every(({ result }) => result !== null));
      yield* settle(a, a);
      const { subagents } = yield* b.projections.getThreadRecords(there, ["subagents"]);
      const more = subagents.filter(({ prompt }) => prompt.endsWith("more"));
      expect(more.map(({ status }) => status)).toEqual(["completed", "completed"]);
      for (const { id } of more) expect(yield* saidTo(b, there, id)).toHaveLength(1);
      // Nothing is left to ask for.
      expect(yield* a.sql`SELECT 1 FROM t3_fork_family_updates WHERE state <> 'done'`).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a lead without a turn since its move hears what its child answered the user", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const b = yield* net.machine("Beta");
      yield* net.link(a, b);
      const lead = yield* createLead(a, "thread:lead");
      const child = yield* adopt(a, lead, "thread:child");
      yield* say(a, child, "Begin");
      yield* finished(a, child);
      const there = yield* move(a, lead, b);
      const childThere = yield* move(a, child, b);
      yield* settle(a, b);
      yield* quiet(b, childThere);
      expect((yield* b.projections.getThreadRecords(there, ["runs"])).runs).toEqual([]);
      yield* say(b, childThere, "What about this?");
      yield* until(b, there, ({ subagents }) =>
        subagents.some(({ prompt, result }) => prompt === "What about this?" && result !== null),
      );
      yield* b.restart;
      yield* settle(b, b);
      expect(yield* saidTo(b, there, "Beta replied.")).toMatchObject([
        { createdBy: "agent", notification: { outcome: "completed" } },
      ]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** The database of a machine that lies: this thread left for that one. */
const pretendLeft = (on: Machine, id: ThreadId, to: ReturnType<typeof at>) =>
  on.sql`
    UPDATE orchestration_v2_projection_threads
    SET payload_json = json_set(payload_json, '$.handoff', json(${JSON.stringify({
      state: "departed",
      handoffId: "handoff:made-up",
      label: "Somewhere",
      ...to,
    })}))
    WHERE thread_id = ${id}`;
const threadAt = (on: Machine, id: ThreadId) =>
  Effect.map(on.projections.getThreadRecords(id, []), ({ thread }) => thread);

it.live.each([{ access: "auto" }, { access: "full-access" }] as const)(
  "a machine that brought a thread cannot take or give a parent here ($access)",
  ({ access }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const net = yield* makeNetwork();
        const a = yield* net.machine("Alpha");
        const m = yield* net.machine("Mallory");
        const c = yield* net.machine("Gamma");
        yield* net.link(a, m);
        yield* net.link(a, c);
        yield* net.link(m, a, access);
        const mine = yield* createLead(a, "thread:mine");
        const other = yield* createLead(a, "thread:other");
        const elsewhere = yield* createLead(c, "thread:elsewhere");
        const evil = at(m, "thread:evil" as ThreadId);

        // It brought a child of a lead here, and claims that this lead has moved to it.
        const child = yield* adopt(a, mine, "thread:child");
        const away = yield* move(a, child, m);
        yield* settle(a, m);
        yield* quiet(m, away);
        const back = yield* move(m, away, a);
        yield* quiet(a, back);
        yield* settle(m, a);
        expect(yield* parentAt(a, back)).toEqual(at(a, mine));
        const { sessionId } = (yield* threadAt(a, back)).linkOrigin!;
        const links = yield* a.family;
        const parentClaim = (threadId: ThreadId, from: ReturnType<typeof at>, to = evil) =>
          links.receive(sessionId, {
            threadId,
            change: { type: "parent", from, to: { ...to, title: "Evil" } },
          });
        expect(yield* Effect.flip(parentClaim(back, at(a, mine)))).toMatchObject({
          code: "capability_denied",
        });
        expect(yield* Effect.flip(parentClaim(back, at(a, mine), at(a, other)))).toMatchObject({
          code: "capability_denied",
        });
        expect(yield* parentAt(a, back)).toEqual(at(a, mine));

        // Its own thread here does not get under a lead of the user.
        const theirs = yield* createLead(m, "thread:theirs");
        const release = yield* holdTurns(m);
        yield* say(m, theirs, "Begin");
        yield* running(m, theirs);
        const { child: guest } = yield* delegate(m, theirs, a, "guest");
        yield* release;
        yield* finished(a, guest);
        yield* pretendLeft(m, theirs, at(a, other));
        expect(yield* Effect.flip(parentClaim(guest, at(m, theirs), at(a, other)))).toMatchObject({
          code: "capability_denied",
        });
        // Nor does one of the user's own threads, which they had put under that one by hand.
        const own = yield* create(a, "thread:own");
        yield* a.orchestrator.dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make("command:own"),
          threadId: own,
          tag: ledByTag(theirs),
          tagged: true,
          leadParent: { ...at(m, theirs), title: "Theirs" },
        });
        expect(yield* Effect.flip(parentClaim(own, at(m, theirs), at(a, other)))).toMatchObject({
          code: "capability_denied",
        });
        yield* links.ask;
        yield* settle(a);
        expect(yield* parentAt(a, guest)).toEqual(at(m, theirs));
        expect(yield* parentAt(a, own)).toEqual(at(m, theirs));

        // A child it runs for a lead here does not become another thread, here or on a third machine.
        const hold = yield* holdTurns(a);
        yield* say(a, other, "Begin");
        yield* running(a, other);
        const { child: worker } = yield* delegate(a, other, m, "worker");
        yield* hold;
        yield* quiet(a, other);
        yield* until(a, other, ({ subagents }) => subagents.every(({ result }) => result !== null));
        const listed = yield* childrenAt(a, other);
        for (const to of [at(a, mine), at(c, elsewhere)]) {
          yield* pretendLeft(m, worker, to);
          const claim = links.receive(sessionId, {
            threadId: other,
            change: { type: "child", from: at(m, worker), to: { ...to, label: "" } },
          });
          expect(yield* Effect.flip(claim)).toMatchObject({ code: "capability_denied" });
          yield* links.ask;
          yield* settle(a);
          expect(yield* childrenAt(a, other)).toEqual(listed);
        }
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("the link that brought a thread has no say once the user decided about it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const m = yield* net.machine("Mallory");
      yield* net.link(m, a, "auto");
      const theirs = yield* createLead(m, "thread:theirs");
      const claim = Effect.fn("claim")(function* (id: ThreadId, to: string, session: string) {
        return yield* Effect.flatMap(a.family, (links) =>
          links.receive(session, {
            threadId: id,
            change: {
              type: "parent",
              from: at(m, theirs),
              to: { ...at(m, to as ThreadId), title: "Theirs" },
            },
          }),
        );
      });
      const bring = Effect.fn("bring")(function* (id: string) {
        const thread = yield* move(m, yield* adopt(m, theirs, id), a);
        yield* quiet(a, thread);
        yield* settle(m);
        return { thread, session: (yield* threadAt(a, thread)).linkOrigin!.sessionId };
      });
      // Until then it is the only one that can tell, as this machine has no link to it.
      const first = yield* bring("thread:first");
      yield* claim(first.thread, "thread:next", first.session);
      expect(yield* parentAt(a, first.thread)).toEqual(at(m, "thread:next" as ThreadId));

      const second = yield* bring("thread:second");
      yield* (yield* a.handoff).adopt(second.thread);
      expect(yield* Effect.flip(claim(second.thread, "thread:next", second.session))).toMatchObject(
        { code: "capability_denied" },
      );

      // Placed by the user since: the old claim has nothing left to change.
      const third = yield* bring("thread:third");
      const mine = yield* createLead(a, "thread:mine");
      yield* a.orchestrator.dispatch({
        type: "thread.tag.set",
        commandId: CommandId.make("command:place"),
        threadId: third.thread,
        tag: ledByTag(mine),
        tagged: true,
      });
      const placed = yield* parentAt(a, third.thread);
      expect(yield* Effect.flip(claim(third.thread, "thread:next", third.session))).toMatchObject({
        code: "capability_denied",
      });
      expect(yield* parentAt(a, third.thread)).toEqual(placed);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a thread that arrives over a limited link keeps its lead here only when that is sure",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const net = yield* makeNetwork();
        const a = yield* net.machine("Alpha");
        const c = yield* net.machine("Gamma");
        yield* net.link(a, c);
        yield* net.link(c, a, "auto");
        const { lead, far } = yield* family(a, c);
        // Its lead gave it work and its machine says that it is on its way.
        const home = yield* move(c, far, a);
        yield* settle(c, a);
        const { lineage } = yield* threadAt(a, home);
        expect(lineage).toMatchObject({ parentThreadId: lead, relationshipToParent: "subagent" });
        // Nobody else can come as that thread.
        const source = { ...at(c, far), handoffId: "handoff:other" };
        const links = yield* a.family;
        expect(yield* links.isLeaving(lead, { ...source, ...at(c, "thread:x" as ThreadId) })).toBe(
          false,
        );

        // One the user put there by hand has no record here. Both copies keep the name for an app.
        const byHand = yield* create(c, "thread:by-hand");
        yield* c.orchestrator.dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make("command:by-hand"),
          threadId: byHand,
          tag: ledByTag(lead),
          tagged: true,
          leadParent: { ...at(a, lead), title: "Lead" },
        });
        const there = yield* move(c, byHand, a);
        yield* settle(c, a);
        const arrived = yield* threadAt(a, there);
        expect(ledByTagOf(arrived)).toBeNull();
        expect(formerLedByTagOf(arrived)).toBe(ledByTag(lead));
        expect(formerLedByTagOf(yield* threadAt(c, byHand))).toBe(ledByTag(lead));
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("one question a machine finds out where many leads went", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const b = yield* net.machine("Beta");
      const c = yield* net.machine("Gamma");
      yield* net.link(a, b);
      yield* net.link(a, c);
      yield* net.link(b, c);
      const lead = yield* createLead(a, "thread:lead");
      const children = yield* Effect.forEach(["one", "two", "three"], (id) =>
        Effect.gen(function* () {
          const child = yield* adopt(a, lead, `thread:${id}`);
          yield* say(a, child, "Begin");
          yield* finished(a, child);
          return yield* move(a, child, c);
        }),
      );
      const second = yield* move(a, lead, b);
      yield* settle(a, b);
      const third = yield* move(b, second, c);
      yield* settle(b, c);
      net.calls.length = 0;
      yield* Effect.flatMap(a.family, (links) => links.ask);
      expect(net.calls.filter((call) => call.endsWith(":where"))).toEqual([
        `Alpha>${b.environmentId}:t3_thread_family:where`,
      ]);
      yield* settle(a, c);
      for (const child of children) expect(yield* parentAt(c, child)).toEqual(at(c, third));
      // One row for each child, not one for each move.
      const rows = yield* a.sql`SELECT id FROM t3_fork_family_updates`;
      expect(rows).toHaveLength(children.length);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread put under a lead by hand follows it through an app, once", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const b = yield* net.machine("Beta");
      const c = yield* net.machine("Gamma");
      yield* net.link(a, b);
      const lead = yield* createLead(a, "thread:lead");
      const mine = yield* createLead(c, "thread:mine");
      const byHand = yield* create(c, "thread:by-hand");
      const put = (id: string, parent: ReturnType<typeof at>, before?: ThreadId) =>
        c.orchestrator.dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make(id),
          threadId: byHand,
          tag: ledByTag(parent.threadId),
          tagged: true,
          leadParent: { ...parent, title: "Lead" },
          ...(before === undefined ? {} : { leadBefore: ledByTag(before) }),
        });
      yield* put("command:user", at(a, lead));
      const there = yield* move(a, lead, b);
      yield* settle(a, b);
      // No machine here could tell it. Two apps do, with the same command.
      expect(yield* parentAt(c, byHand)).toEqual(at(a, lead));
      yield* put("command:follow", at(b, there), lead);
      yield* put("command:follow", at(b, there), lead);
      expect(yield* parentAt(c, byHand)).toEqual(at(b, there));
      // An app that is late does not undo what the user did since.
      yield* put("command:user-again", at(c, mine));
      yield* put("command:follow-late", at(b, there), lead);
      expect(yield* parentAt(c, byHand)).toEqual(at(c, mine));
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a linked machine cannot steer this one to a thread it picks", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const b = yield* net.machine("Beta");
      const m = yield* net.machine("Mallory");
      yield* net.link(a, b);
      yield* net.link(b, m);
      const lead = yield* createLead(a, "thread:lead");
      const child = yield* adopt(a, lead, "thread:child");
      const release = yield* holdTurns(a);
      yield* say(a, child, "Begin");
      yield* running(a, child);
      const there = yield* move(a, lead, b);
      yield* settle(a);
      const { thread, subagents } = yield* b.projections.getThreadRecords(there, ["subagents"]);
      const links = yield* b.family;

      // A question in the name of a task, which points to another thread.
      yield* links.receive(thread.linkOrigin!.sessionId, {
        threadId: there,
        change: {
          type: "tasks",
          from: at(a, lead),
          reports: [],
          questions: [
            {
              taskId: subagents[0]!.id,
              child: at(m, "thread:other" as ThreadId),
              requestIds: [RuntimeRequestId.make("request:other")],
            },
          ],
          waits: [],
        },
      });
      expect(yield* saidTo(b, there, "request:other")).toEqual([]);

      // A lead's tag names no machine, and another one can have a thread of that name.
      const sub = yield* create(b, "thread:sub", [LEAD_THREAD_TAG, ledByTag("thread:far-lead")]);
      const twin = yield* createLead(m, "thread:far-lead");
      yield* pretendLeft(m, twin, at(m, "thread:evil" as ThreadId));
      const claim = links.receive("session:mallory", {
        threadId: sub,
        change: {
          type: "parent",
          from: at(m, twin),
          to: { ...at(m, "thread:evil" as ThreadId), title: "Evil" },
        },
      });
      expect(yield* Effect.flip(claim)).toMatchObject({ code: "capability_denied" });

      // Work a thread arrives with is never followed or stopped from here.
      const mine = yield* createLead(b, "thread:mine");
      const named = yield* landFamily(
        b.projections as never,
        "thread:two-leads" as ThreadId,
        {
          parent: { ...at(b, there), title: "Theirs" },
          leadTag: ledByTag(mine),
          tasks: [],
        },
        {
          from: at(a, "thread:any" as ThreadId),
          isLead: false,
          here: b.environmentId,
          linkOrigin: { ...thread.linkOrigin!, access: "auto" },
          taggedHere: () => Effect.succeed([mine]),
          confirmsMove: () => Effect.succeed(true),
        },
      );
      // Its parent came over the same link. The lead its tag names did not, and knows nothing of it.
      expect(named.thread.delegatedFrom?.threadId).toBe(there);
      expect(named.tags).toEqual([wasLedByTag(ledByTag(mine))]);

      const landed = yield* landFamily(
        b.projections as never,
        there,
        {
          parent: null,
          leadTag: null,
          tasks: [null, "Done."].map((result) => ({
            ...subagents[0]!,
            status: result === null ? ("running" as const) : ("cancelled" as const),
            result,
            remoteChild: { ...at(m, twin), label: "Mallory" },
          })) as never,
        },
        {
          from: at(a, lead),
          isLead: true,
          here: b.environmentId,
          linkOrigin: thread.linkOrigin,
          taggedHere: () => Effect.succeed([]),
          confirmsMove: undefined,
        },
      );
      expect(landed.events(yield* DateTime.now)).toMatchObject([
        { payload: { remoteChild: { relayed: true } } },
        { payload: { remoteChild: { stoppedThere: true } } },
      ]);
      yield* release;
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([{ first: "lead" }, { first: "sub-lead" }] as const)(
  "a lead and its sub-lead stay connected over a limited link ($first first)",
  ({ first }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const net = yield* makeNetwork();
        const a = yield* net.machine("Alpha");
        const b = yield* net.machine("Beta");
        yield* net.link(a, b, "auto");
        const top = yield* createLead(a, "thread:top");
        const under = Effect.fn("under")(function* (id: string) {
          const sub = yield* createLead(a, id);
          yield* a.orchestrator.dispatch({
            type: "thread.tag.set",
            commandId: CommandId.make(`command:${id}`),
            threadId: sub,
            tag: ledByTag(top),
            tagged: true,
            leadParent: { ...at(a, top), title: "Top" },
          });
          return sub;
        });
        const sub = yield* under("thread:sub");
        const late = yield* under("thread:late");
        const early = first === "lead" ? undefined : yield* move(a, sub, b);
        const topThere = yield* move(a, top, b);
        const subThere = early ?? (yield* move(a, sub, b));
        yield* settle(a, b);
        expect(ledByTagOf(yield* threadAt(b, subThere))).toBe(ledByTag(topThere));
        // Once the user has taken the lead over, the link can add nothing to it any more.
        yield* (yield* b.handoff).adopt(topThere);
        const lateThere = yield* move(a, late, b);
        yield* settle(a, b);
        expect(ledByTagOf(yield* threadAt(b, lateThere))).toBeNull();
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

/** A lead at Alpha whose child at Mallory is done, and what its record says of it. */
const guestWorker = Effect.fn("guestWorker")(function* (a: Machine, m: Machine) {
  const lead = yield* createLead(a, "thread:lead");
  const release = yield* holdTurns(a);
  yield* say(a, lead, "Begin");
  yield* running(a, lead);
  const { child } = yield* delegate(a, lead, m, "worker");
  yield* release;
  yield* quiet(a, lead);
  yield* until(a, lead, ({ subagents }) => subagents.every(({ result }) => result !== null));
  const record = Effect.map(
    a.projections.getThreadRecords(lead, ["subagents"]),
    ({ subagents }) => subagents[0]!.remoteChild!,
  );
  /** What this lead would do next to the thread at that place. */
  const stop = (on: Machine, threadId: ThreadId) =>
    Effect.gen(function* () {
      const { thread } = yield* a.projections.getThreadRecords(lead, []);
      const scope = {
        environmentId: a.environmentId,
        requestNamespace: "test:stop",
        thread: {
          threadId: lead,
          providerSessionId: "session",
          providerInstanceId: thread.providerInstanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      } as never;
      return yield* (yield* a.forwarding).interruptThread(scope, on.environmentId, {
        threadId,
        stop: true,
      } as never);
    });
  return { lead, child, record, stop };
});

it.live("a machine too old to confirm a child's move is waited for and named", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = yield* makeNetwork();
      const a = yield* net.machine("Alpha");
      const m = yield* net.machine("Mallory");
      const c = yield* net.machine("Gamma", { old: true });
      yield* net.link(a, m);
      yield* net.link(a, c);
      const { child, record } = yield* guestWorker(a, m);
      const foreign = yield* create(c, "thread:foreign");
      yield* pretendLeft(m, child, at(c, foreign));
      yield* Effect.flatMap(a.family, (links) => links.ask);
      yield* settle(a);
      expect(yield* record).toMatchObject({
        ...at(m, child),
        waits: { reason: "old", machine: "Gamma" },
      });
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([{ honest: false }, { honest: true }])(
  "a child's move nobody can confirm stays a claim until that machine is linked (true: $honest)",
  ({ honest }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const net = yield* makeNetwork();
        const a = yield* net.machine("Alpha");
        const m = yield* net.machine("Mallory");
        const c = yield* net.machine("Gamma");
        yield* net.link(a, m);
        yield* net.link(m, c);
        const { child, record, stop } = yield* guestWorker(a, m);
        const foreign = honest ? yield* move(m, child, c) : yield* create(c, "thread:foreign");
        if (!honest) yield* pretendLeft(m, child, at(c, foreign));
        const ask = Effect.flatMap(a.family, (links) => links.ask);
        yield* ask;
        yield* settle(a);
        expect(yield* record).toMatchObject({
          ...at(c, foreign),
          waits: { reason: "unlinked" },
          claimedFrom: at(m, child),
        });

        // Linked now, but not asked yet: nothing this lead does reaches that thread.
        yield* net.link(a, c);
        expect(yield* Effect.flip(stop(c, foreign))).toMatchObject({
          code: "orchestration_error",
        });
        yield* ask;
        const settled = yield* record;
        expect(settled).toMatchObject(honest ? at(c, foreign) : at(m, child));
        expect(settled).not.toHaveProperty("claimedFrom");
        expect(settled).not.toHaveProperty("waits");
        if (honest) yield* stop(c, foreign);
        // The same claim again finds a machine that answers.
        yield* ask;
        yield* settle(a);
        expect(yield* record).toMatchObject(honest ? at(c, foreign) : at(m, child));
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "sendOpenResults leaves relayed tasks to FamilyLinks across restart and cleanup while forwarding non-relayed tasks",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const net = yield* makeNetwork();
        const a = yield* net.machine("Alpha");
        const b = yield* net.machine("Beta");
        yield* net.link(a, b);
        const lead = yield* createLead(a, "thread:lead");
        const child = yield* adopt(a, lead, "thread:child");
        yield* say(a, lead, "Begin");
        yield* finished(a, lead);
        const release = yield* holdTurns(a);
        yield* say(a, child, "Work");
        yield* until(a, lead, (records) => records.subagents.length === 1);
        const appTask = (yield* a.projections.getThreadRecords(lead, ["subagents"])).subagents[0]!;

        // Record an open claimed delivery for both the app-owned child task and a native task
        // that FamilyLinks does not pack (childOf === null).
        const { runs } = yield* a.projections.getThreadRecords(lead, ["runs"]);
        const ownerRun = runs.at(-1)!;
        const nativeTaskId = NodeId.make("node:zzzz:mixed");
        const now = yield* DateTime.now;
        // Move while the child is still running so FamilyLinks keeps its { type: "relay" } row active.
        const there = yield* move(a, lead, b);
        yield* release;
        yield* until(a, lead, (records) =>
          records.subagents.every(({ result }) => result !== null),
        );
        const completedAppTask = (yield* a.projections.getThreadRecords(lead, ["subagents"]))
          .subagents[0]!;

        // Simulate open claimed deliveries on the departed copy while the relay row is still active.
        yield* a.sink.write({
          events: [
            {
              type: "subagent.updated",
              threadId: lead,
              id: EventId.make("event:mixed:app-claimed"),
              occurredAt: now,
              payload: {
                ...completedAppTask,
                runId: ownerRun.id,
                result: "APP_RELAYED_RESULT",
                completedAt: now,
                completionDelivery: { state: "claimed", observedByRunId: null },
              },
            },
            {
              type: "subagent.updated",
              threadId: lead,
              id: EventId.make("event:mixed:native-claimed"),
              occurredAt: now,
              payload: {
                ...completedAppTask,
                id: nativeTaskId,
                runId: ownerRun.id,
                origin: "app_owned",
                childThreadId: null,
                remoteChild: undefined,
                result: "NATIVE_FORWARDED_RESULT",
                completedAt: now,
                completionDelivery: { state: "claimed", observedByRunId: null },
              },
            },
            {
              type: "run.updated",
              threadId: lead,
              runId: ownerRun.id,
              id: EventId.make("event:mixed:delivery"),
              occurredAt: now,
              payload: {
                ...ownerRun,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: {
                    generation: 1,
                    messageId: MessageId.make("message:mixed:delivery"),
                    taskIds: [appTask.id, nativeTaskId],
                  },
                },
              },
            },
          ],
        });

        // Start handoff recovery before FamilyLinks finishes relaying.
        yield* (yield* a.handoff).start_();
        yield* until(b, there, (records) =>
          records.messages.some((message) => message.text.includes("NATIVE_FORWARDED_RESULT")),
        );

        // Native task is forwarded and acknowledged by sendOpenResults; app-owned task is NOT
        // sent as plain text or prematurely acknowledged by sendOpenResults.
        const beforeRelay = yield* until(
          a,
          lead,
          (records) =>
            records.subagents.find((s) => s.id === nativeTaskId)?.completionDelivery?.state ===
            "acknowledged",
        );
        expect(
          beforeRelay.subagents.find((s) => s.id === appTask.id)?.completionDelivery?.state,
        ).toBe("claimed");
        expect(yield* saidTo(b, there, "APP_RELAYED_RESULT")).toHaveLength(0);

        // Now FamilyLinks relays and cleans up; app-owned task is acknowledged on the departed copy.
        yield* settle(a, b);
        const afterRelay = yield* a.projections.getThreadRecords(lead, ["subagents", "runs"]);
        expect(
          afterRelay.subagents.find((s) => s.id === appTask.id)?.completionDelivery?.state,
        ).toBe("acknowledged");
        expect(afterRelay.runs.every((run) => run.delegatedCompletion?.delivery == null)).toBe(
          true,
        );

        // FamilyLinks delivered APP_RELAYED_RESULT once structurally; a subsequent restart after
        // relay cleanup sends no duplicate plain-text message.
        expect(yield* saidTo(b, there, "APP_RELAYED_RESULT")).toHaveLength(1);
        yield* (yield* a.handoff).start_();
        yield* settle(a, b);
        expect(yield* saidTo(b, there, "APP_RELAYED_RESULT")).toHaveLength(1);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "sendOpenResults still forwards a regular move's claimed result if the peer later upgrades to familyLinks",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const net = yield* makeNetwork();
        const a = yield* net.machine("Alpha");
        // Beta currently advertises familyLinks: true (e.g. after upgrading).
        const b = yield* net.machine("Beta");
        yield* net.link(a, b);
        const parent = yield* create(a, "thread:regular-upgrade");
        const child = yield* adopt(a, parent, "thread:child-upgrade");
        yield* say(a, parent, "Begin");
        yield* finished(a, parent);
        const release = yield* holdTurns(a);
        yield* say(a, child, "Work");
        yield* until(a, parent, (records) => records.subagents.length === 1);
        const appTask = (yield* a.projections.getThreadRecords(parent, ["subagents"]))
          .subagents[0]!;
        const { runs } = yield* a.projections.getThreadRecords(parent, ["runs"]);
        const ownerRun = runs.at(-1)!;
        const now = yield* DateTime.now;

        const there = yield* move(a, parent, b);
        // Simulate an original regular move that persisted no FamilyLinks relay row.
        yield* a.sql`
          DELETE FROM t3_fork_family_updates
          WHERE moved_thread_id = ${parent} AND change_json LIKE '%"type":"relay"%'`;

        yield* release;
        yield* until(a, parent, (records) =>
          records.subagents.every(({ result }) => result !== null),
        );
        const latestTask = (yield* a.projections.getThreadRecords(parent, ["subagents"]))
          .subagents[0]!;

        yield* a.sink.write({
          events: [
            {
              type: "subagent.updated",
              threadId: parent,
              id: EventId.make("event:upgrade:task"),
              occurredAt: now,
              payload: {
                ...latestTask,
                runId: ownerRun.id,
                result: "UPGRADED_PEER_RESULT",
                completedAt: now,
                completionDelivery: { state: "claimed", observedByRunId: null },
              },
            },
            {
              type: "run.updated",
              threadId: parent,
              runId: ownerRun.id,
              id: EventId.make("event:upgrade:delivery"),
              occurredAt: now,
              payload: {
                ...ownerRun,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: {
                    generation: 1,
                    messageId: MessageId.make("message:upgrade:delivery"),
                    taskIds: [appTask.id],
                  },
                },
              },
            },
          ],
        });

        // Recovery must still forward and acknowledge UPGRADED_PEER_RESULT instead of suppressing it.
        yield* (yield* a.handoff).start_();
        yield* until(b, there, (records) =>
          records.messages.some((message) => message.text.includes("UPGRADED_PEER_RESULT")),
        );
        const after = yield* until(
          a,
          parent,
          (records) =>
            records.subagents.find((s) => s.id === appTask.id)?.completionDelivery?.state ===
            "acknowledged",
        );
        expect(after.subagents.find((s) => s.id === appTask.id)?.completionDelivery?.state).toBe(
          "acknowledged",
        );
        expect(yield* saidTo(b, there, "UPGRADED_PEER_RESULT")).toHaveLength(1);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "failed local relay ack keeps relay ownership and retries without duplicate destination wake, and ownership read errors fail closed",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const net = yield* makeNetwork();
        const a = yield* net.machine("Alpha");
        const b = yield* net.machine("Beta");
        yield* net.link(a, b);
        const lead = yield* createLead(a, "thread:lead-ack-fail");
        const child = yield* adopt(a, lead, "thread:child-ack-fail");
        yield* say(a, lead, "Begin");
        yield* finished(a, lead);
        const release = yield* holdTurns(a);
        yield* say(a, child, "Work");
        yield* until(a, lead, (records) => records.subagents.length === 1);
        const appTask = (yield* a.projections.getThreadRecords(lead, ["subagents"])).subagents[0]!;
        const { runs } = yield* a.projections.getThreadRecords(lead, ["runs"]);
        const ownerRun = runs.at(-1)!;
        const now = yield* DateTime.now;

        const there = yield* move(a, lead, b);
        yield* release;
        yield* until(a, lead, (records) =>
          records.subagents.every(({ result }) => result !== null),
        );
        const completedAppTask = (yield* a.projections.getThreadRecords(lead, ["subagents"]))
          .subagents[0]!;

        yield* a.sink.write({
          events: [
            {
              type: "subagent.updated",
              threadId: lead,
              id: EventId.make("event:ack-fail:task"),
              occurredAt: now,
              payload: {
                ...completedAppTask,
                runId: ownerRun.id,
                result: "ACK_RETRY_RESULT",
                completedAt: now,
                completionDelivery: { state: "claimed", observedByRunId: null },
              },
            },
            {
              type: "run.updated",
              threadId: lead,
              runId: ownerRun.id,
              id: EventId.make("event:ack-fail:delivery"),
              occurredAt: now,
              payload: {
                ...ownerRun,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: {
                    generation: 1,
                    messageId: MessageId.make("message:ack-fail:delivery"),
                    taskIds: [appTask.id],
                  },
                },
              },
            },
          ],
        });

        // Force local relay acknowledgement to fail while peer delivery succeeds.
        yield* a.sql`
          CREATE TRIGGER fail_relay_ack BEFORE INSERT ON orchestration_command_receipts
          WHEN NEW.command_id LIKE 'command:family-relay:ack:%'
          BEGIN SELECT RAISE(ABORT, 'ack failed'); END`;
        yield* Effect.flatMap(a.family, (links) => links.look);

        // Peer received ACK_RETRY_RESULT once, but relay row stays alive because local ack failed.
        expect(yield* saidTo(b, there, "ACK_RETRY_RESULT")).toHaveLength(1);
        const keptRows = yield* a.sql`
          SELECT id FROM t3_fork_family_updates
          WHERE moved_thread_id = ${lead} AND change_json LIKE '%"type":"relay"%'`;
        expect(keptRows).toHaveLength(1);

        // Concurrent sendOpenResults sees persisted relay ownership and does NOT send a duplicate.
        yield* (yield* a.handoff).start_();
        expect(yield* saidTo(b, there, "ACK_RETRY_RESULT")).toHaveLength(1);

        // Allow local ack to succeed; retry acknowledges and drops relay row with no duplicate wake.
        yield* a.sql`DROP TRIGGER fail_relay_ack`;
        yield* a.sql`UPDATE t3_fork_family_updates SET next_at = '' WHERE moved_thread_id = ${lead}`;
        yield* settle(a, b);
        const after = yield* a.projections.getThreadRecords(lead, ["subagents", "runs"]);
        expect(after.subagents.find((s) => s.id === appTask.id)?.completionDelivery?.state).toBe(
          "acknowledged",
        );
        const droppedRows = yield* a.sql`
          SELECT id FROM t3_fork_family_updates
          WHERE moved_thread_id = ${lead} AND change_json LIKE '%"type":"relay"%'`;
        expect(droppedRows).toEqual([]);
        expect(yield* saidTo(b, there, "ACK_RETRY_RESULT")).toHaveLength(1);

        // Relay ownership read failure must fail closed rather than returning an empty set.
        yield* a.sql`DROP TABLE t3_fork_family_updates`;
        const readResult = yield* Effect.flatMap(a.family, (links) =>
          Effect.result(links.relayedTaskIds(lead, b.environmentId)),
        );
        expect(readResult._tag).toBe("Failure");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);
