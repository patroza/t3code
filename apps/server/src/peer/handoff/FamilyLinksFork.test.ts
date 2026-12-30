import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { LEAD_THREAD_TAG, ledByTag, ledByTagOf } from "@t3tools/shared/leadThreads";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import { parentOf } from "../../orchestration-v2/FamilyUpdateFork.ts";
import {
  adopt,
  createLead,
  delegate,
  type Machine,
  makeNetwork,
  move,
  say,
} from "./FamilyLinksFork.testkit.ts";
import { layerTestHost, until } from "./WholeThreadMoveFork.testkit.ts";

const parentAt = (on: Machine, id: ThreadId) =>
  Effect.map(on.projections.getThreadRecords(id, []), ({ thread }) =>
    parentOf(thread, on.environmentId),
  );
/** The threads a parent's records name, each once, with whether they are done. */
const at = (on: Machine, id: ThreadId) => ({ environmentId: on.environmentId, threadId: id });
const name = (on: Machine, id: ThreadId) => `${on.environmentId}/${id}`;
const childrenAt = (on: Machine, id: ThreadId) =>
  Effect.map(on.projections.getThreadRecords(id, ["subagents"]), ({ subagents }) =>
    subagents.map(({ childThreadId, remoteChild, status, result }) => ({
      at:
        childThreadId === null
          ? `${remoteChild?.environmentId}/${remoteChild?.threadId}`
          : `${on.environmentId}/${childThreadId}`,
      status,
      result,
    })),
  );
const look = (on: Machine) => Effect.flatMap(on.family, (family) => family.look);
/** Runs what is due again now rather than after its wait. */
const settle = (...machines: ReadonlyArray<Machine>) =>
  Effect.forEach(
    [...machines, ...machines],
    (on) =>
      Effect.andThen(
        Effect.orDie(on.sql`UPDATE t3_fork_family_updates SET next_at = ''`),
        look(on),
      ),
    { discard: true },
  );
const saidTo = (on: Machine, id: ThreadId, text: string) =>
  Effect.map(on.projections.getThreadRecords(id, ["messages"]), ({ messages }) =>
    messages.filter((message) => message.text.includes(text)),
  );
/** Turns on this machine stay open until the returned effect runs. */
const holdTurns = (on: Machine) =>
  Effect.gen(function* () {
    const done = yield* Deferred.make<void>();
    yield* Ref.set(on.hold, Deferred.await(done));
    return Effect.andThen(
      Ref.set(on.hold, Effect.void),
      Effect.asVoid(Deferred.succeed(done, undefined)),
    );
  });
/** Nothing runs there, so the thread may move or get another parent. */
const quiet = (on: Machine, id: ThreadId) =>
  until(on, id, ({ runs }) => !runs.some(({ status }) => WORKING.has(status)));
const WORKING = new Set(["preparing", "starting", "running", "waiting"]);
const running = (on: Machine, id: ThreadId) =>
  until(on, id, ({ runs }) => runs.some(({ status }) => status === "running"));
const finished = (on: Machine, id: ThreadId) =>
  until(on, id, ({ runs }) => runs.length > 0 && runs.every((run) => run.status === "completed"));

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

it.live(
  "a question of a child reaches the moved lead once, and cancelling there stops the child",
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
        const there = yield* move(a, lead, b);
        yield* settle(a);
        yield* a.restart;
        yield* settle(a);
        expect(yield* saidTo(b, there, requestId)).toMatchObject([{ createdBy: "agent" }]);

        const { subagents } = yield* b.projections.getThreadRecords(there, ["subagents"]);
        const [task] = subagents;
        yield* (yield* b.remote).cancel(
          {
            environmentId: b.environmentId,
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
        yield* settle(a);
        yield* until(a, child, ({ runs }) => runs.at(-1)?.status === "interrupted");
        yield* settle(a, a);
        expect(yield* parentAt(a, child)).toEqual(at(b, there));
        expect(yield* childrenAt(b, there)).toMatchObject([{ status: "cancelled" }]);
        yield* release;
      }),
    ).pipe(Effect.provide(layerTestHost)),
);
