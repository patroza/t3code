import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  FamilyMoveChoice,
  FamilyMoveJob,
  FamilyMovePlan,
  FamilyMoveThreadState,
} from "@t3tools/contracts/familyMoveRpc";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2Notification } from "@t3tools/contracts/orchestrationV2";
import { familyPointer, isLeadThread, ledByTag, ledByTagOf } from "@t3tools/shared/leadThreads";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { CarriedMessage } from "../../orchestration-v2/FamilyUpdateFork.ts";
import { cutIds } from "../../orchestration-v2/ThreadMoveGuardFork.ts";
import {
  adopt,
  at,
  createLead,
  delegate,
  finished,
  holdTurns,
  type Machine,
  makeNetwork,
  move,
  parentAt,
  quiet,
  running,
  say,
  settle,
} from "./FamilyLinksFork.testkit.ts";
import {
  cardEvents,
  git,
  layerTestHost,
  modelSelection,
  until,
} from "./WholeThreadMoveFork.testkit.ts";

interface Member {
  readonly on: Machine;
  readonly id: ThreadId;
  readonly parent: Member | null;
  readonly isLead: boolean;
  /** What it says of its parent when the user looks. */
  readonly pointer: string;
}

/** Alpha: top, sub under it, leaf under sub, near under top. Gamma: far under top, deep under far. */
const plant = Effect.fn("plant")(function* (isLeafNew = false) {
  const net = yield* makeNetwork();
  const a = yield* net.machine("Alpha");
  const b = yield* net.machine("Beta");
  const c = yield* net.machine("Gamma");
  yield* net.link(a, b);
  yield* net.link(a, c);
  yield* net.link(c, b);
  yield* net.link(b, c);
  const top = yield* createLead(a, "thread:top");
  const sub = yield* createLead(a, "thread:sub");
  yield* a.orchestrator.dispatch({
    type: "thread.tag.set",
    commandId: CommandId.make("command:sub"),
    threadId: sub,
    tag: ledByTag(top),
    tagged: true,
    leadParent: { ...at(a, top), title: "Top" },
  });
  const leaf = yield* adopt(a, sub, "thread:leaf");
  const near = yield* adopt(a, top, "thread:near");
  const release = yield* holdTurns(a);
  yield* say(a, top, "Begin");
  yield* running(a, top);
  const { child: far } = yield* delegate(a, top, c, "far");
  yield* release;
  yield* quiet(a, top);
  yield* finished(c, far);
  const deep = yield* adopt(c, far, "thread:deep");
  for (const [on, id] of [
    ...(isLeafNew ? [] : [[a, leaf] as const]),
    [a, near],
    [c, deep],
  ] as const) {
    yield* say(on, id, "Begin");
    yield* finished(on, id);
  }
  yield* quiet(a, top);
  yield* quiet(c, far);
  const member = (on: Machine, id: ThreadId, parent: Member | null, isLead = false) =>
    Effect.map(on.projections.getThreadRecords(id, []), ({ thread }): Member => ({
      on,
      id,
      parent,
      isLead,
      pointer: familyPointer(thread),
    }));
  const topOne = yield* member(a, top, null, true);
  const subOne = yield* member(a, sub, topOne, true);
  const farOne = yield* member(c, far, topOne);
  const tree = {
    top: topOne,
    sub: subOne,
    leaf: yield* member(a, leaf, subOne),
    near: yield* member(a, near, topOne),
    far: farOne,
    deep: yield* member(c, deep, farOne),
  } satisfies Record<string, Member>;
  return { net, a, b, c, tree };
});
type Tree = Effect.Success<ReturnType<typeof plant>>["tree"];
type Name = keyof Tree;
const NAMES: ReadonlyArray<Name> = ["top", "sub", "leaf", "near", "far", "deep"];

const planOf = (
  tree: Tree,
  to: Machine,
  moves: ReadonlyArray<Name>,
  choice: FamilyMoveChoice = "own",
  id = "move",
): FamilyMovePlan => ({
  id,
  root: at(tree.top.on, tree.top.id),
  destination: { environmentId: to.environmentId, label: to.name },
  choice,
  threads: NAMES.map((name) => {
    const { on, id: threadId, parent, isLead, pointer } = tree[name];
    return {
      ...at(on, threadId),
      title: name,
      machine: on.name,
      parent: parent === null ? null : at(parent.on, parent.id),
      isLead,
      pointer,
      moves: moves.includes(name),
    };
  }),
});

const jobOn = (on: Machine, id = "move") =>
  Effect.gen(function* () {
    const seen = yield* (yield* on.moves).changes.pipe(Stream.take(1), Stream.runCollect);
    return seen[0]?.find((job) => job.plan.id === id);
  });
/** Waits for this machine's part to look like that. */
const jobUntil = (on: Machine, is: (job: FamilyMoveJob) => boolean) =>
  Effect.gen(function* () {
    const found = yield* (yield* on.moves).changes.pipe(
      Stream.map((jobs) => jobs.find((job) => job.plan.id === "move")),
      Stream.filter((job) => job !== undefined && is(job)),
      Stream.runHead,
    );
    return Option.getOrThrow(found)!;
  });
const isOver = ({ threads }: FamilyMoveJob) =>
  threads.every(({ state }) => ["moved", "failed", "stopped", "gone"].includes(state));
const stateOf = (job: FamilyMoveJob, { id }: Member): FamilyMoveThreadState["state"] | undefined =>
  job.threads.find(({ threadId }) => threadId === id)?.state;
const begin = (on: Machine, plan: FamilyMovePlan) =>
  Effect.flatMap(on.moves, (moves) => moves.start({ plan, check: false }));

/** Where each thread is now: exactly one copy that is not left behind. */
const placesOf = Effect.fn("placesOf")(function* (tree: Tree, to: Machine) {
  const places = new Map<Name, { readonly on: Machine; readonly id: ThreadId }>();
  for (const name of NAMES) {
    const { on, id } = tree[name];
    const { thread } = yield* on.projections.getThreadRecords(id, []);
    const there = yield* to.sql<{ readonly thread_id: ThreadId }>`
      SELECT thread_id FROM orchestration_v2_projection_threads
      WHERE json_extract(payload_json, '$.movedFrom.threadId') = ${id}`;
    if (thread.handoff?.state === "departed") {
      expect(there).toHaveLength(1);
      expect(there[0]!.thread_id).toBe(thread.handoff.threadId);
      places.set(name, { on: to, id: thread.handoff.threadId });
    } else {
      expect(there).toHaveLength(0);
      places.set(name, { on, id });
    }
  }
  return places;
});

/** Every thread is where the plan said, and names its parent there. */
const expectPlaces = Effect.fn("expectPlaces")(function* (
  tree: Tree,
  to: Machine,
  moved: ReadonlyArray<Name>,
) {
  const places = yield* placesOf(tree, to);
  expect(NAMES.filter((name) => places.get(name)!.on === to)).toEqual(
    NAMES.filter((name) => moved.includes(name)),
  );
  for (const name of NAMES) {
    const { parent, isLead } = tree[name];
    const { on, id } = places.get(name)!;
    const { thread: now } = yield* on.projections.getThreadRecords(id, []);
    expect([name, isLeadThread(now)]).toEqual([name, isLead]);
    if (parent === null) continue;
    const above = places.get(NAMES.find((other) => tree[other].id === parent.id)!)!;
    yield* until(
      on,
      id,
      ({ runs }) => !runs.some(({ status }) => ["running", "starting"].includes(status)),
    );
    if (name === "sub") {
      const { thread } = yield* on.projections.getThreadRecords(id, []);
      expect([name, ledByTagOf(thread)]).toEqual([name, ledByTag(above.id)]);
    } else expect([name, yield* parentAt(on, id)]).toEqual([name, at(above.on, above.id)]);
  }
});
const linksFollow = Effect.fn("linksFollow")(function* (...machines: ReadonlyArray<Machine>) {
  yield* settle(...machines);
  for (const on of machines) yield* Effect.flatMap(on.family, (links) => links.ask);
  yield* settle(...machines);
});

/** What the agent that arrived reads of its move, after everything that was said before. */
const noteAt = Effect.fn("noteAt")(function* (on: Machine, id: ThreadId) {
  const { messages } = yield* on.projections.getThreadRecords(id, ["messages"]);
  const history = messages.filter(({ runId }) => runId === null).map(({ text }) => text);
  expect(history.join("\n")).not.toContain("Subagents this thread started before it moved");
  // Only the word about its checkout comes after it.
  const note = history.at(-2) ?? "";
  expect(history.at(-1)).toContain("on no branch here");
  expect(note).toMatch(/^This thread has moved to Beta\. The move is finished\. No card/);
  return note.split("\n").filter((line) => line.startsWith("- "));
});
const stayedOn = (on: Machine, id: ThreadId) =>
  `on ${on.name} (thread ${id}, environment ${on.environmentId})`;

it.live.each([
  { choice: "thread", moves: ["top"] },
  { choice: "machine", moves: ["top", "sub", "leaf", "near"] },
  { choice: "everywhere", moves: NAMES },
  { choice: "own", moves: ["sub", "far"] },
] as const)(
  "$choice: what the plan shows is what happens, on three machines",
  ({ choice, moves }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, b, c, tree } = yield* plant();
        const plan = planOf(tree, b, moves, choice);
        yield* begin(a, plan);
        yield* begin(c, plan);
        for (const on of [a, c])
          if (NAMES.some((name) => tree[name].on === on && moves.some((one) => one === name)))
            expect((yield* jobUntil(on, isOver)).threads.map(({ state }) => state)).not.toContain(
              "failed",
            );
        for (const name of moves) {
          const there = (yield* placesOf(tree, b)).get(name)!;
          yield* quiet(b, there.id);
          // Nobody was at work, so nothing starts there but a report that was still held back.
          const { messages } = yield* b.projections.getThreadRecords(there.id, ["messages"]);
          const starts = messages.filter(({ role, runId }) => role === "user" && runId !== null);
          expect([name, starts.filter(({ text }) => !text.startsWith("Delegated task"))]).toEqual([
            name,
            [],
          ]);
        }
        const now = yield* placesOf(tree, b);
        const wanted = (name: Name, below = "") => {
          const { on, id } = tree[name];
          const isIn = moves.some((one) => one === name);
          const where = !isIn
            ? `stayed ${stayedOn(on, id)}`
            : on === c
              ? `was to go to Beta by itself, from Gamma (there thread ${id}, environment ${c.environmentId})`
              : `came along (now thread ${now.get(name)!.id})`;
          return `- "${name}"${below} ${where}.`;
        };
        if (moves.some((one) => one === "top"))
          expect((yield* noteAt(b, now.get("top")!.id)).toSorted()).toEqual(
            [
              wanted("sub"),
              wanted("leaf", ', under "sub",'),
              wanted("near"),
              wanted("far"),
              wanted("deep", ', under "far",'),
            ].toSorted(),
          );
        else {
          expect(yield* noteAt(b, now.get("sub")!.id)).toEqual([wanted("leaf")]);
          expect(yield* noteAt(b, now.get("far")!.id)).toEqual([wanted("deep")]);
        }
        yield* linksFollow(a, c, b);
        yield* expectPlaces(tree, b, moves);
        // Sent again after a lost answer, it is the same move.
        yield* begin(a, plan);
        yield* expectPlaces(tree, b, moves);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([{ when: "before" }, { when: "after" }] as const)(
  "a restart $when a thread arrives neither loses nor doubles one",
  ({ when }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { net, a, b, c, tree } = yield* plant();
        const moves: ReadonlyArray<Name> = ["top", "sub", "leaf", "near"];
        const reached = yield* net.stopAt({ tool: "t3_thread_import", when });
        yield* begin(a, planOf(tree, b, moves, "machine"));
        yield* reached;
        yield* a.restart;
        yield* b.restart;
        const job = yield* jobUntil(a, isOver);
        expect(new Set(job.threads.map(({ state }) => state))).toEqual(new Set(["moved"]));
        for (const { id } of (yield* placesOf(tree, b)).values())
          if (id.startsWith("thread:import:")) yield* quiet(b, id);
        yield* linksFollow(a, c, b);
        yield* expectPlaces(tree, b, moves);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("one thread that fails stays right, and moves when tried again", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, c, tree } = yield* plant();
      const folder = `${a.repo}-plain`;
      yield* (yield* FileSystem.FileSystem).makeDirectory(folder);
      yield* a.sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.worktreePath', ${folder})
        WHERE thread_id = ${tree.leaf.id}`;
      // One that ran inside the provider, which cannot move.
      const { subagents } = yield* a.projections.getThreadRecords(tree.top.id, ["subagents"]);
      const native = {
        ...subagents[0]!,
        id: NodeId.make("node:native"),
        origin: "provider_native" as const,
        childThreadId: null,
        result: "NATIVE REPORT",
      };
      yield* a.sink.write({
        events: [
          {
            id: EventId.make("seed:native"),
            type: "subagent.updated",
            threadId: tree.top.id,
            nodeId: native.id,
            driver: native.driver,
            occurredAt: yield* DateTime.now,
            payload: native,
          },
        ],
      });
      const moves: ReadonlyArray<Name> = ["top", "sub", "leaf", "near"];
      yield* begin(a, planOf(tree, b, moves, "machine"));
      const job = yield* jobUntil(a, isOver);
      expect(stateOf(job, tree.leaf)).toBe("failed");
      const arrived = (yield* placesOf(tree, b)).get("top")!.id;
      expect(yield* noteAt(b, arrived)).toContain(
        `- "leaf", under "sub", could not move, so it stayed ${stayedOn(a, tree.leaf.id)}.`,
      );
      const { messages } = yield* b.projections.getThreadRecords(arrived, ["messages"]);
      expect(messages.find(({ text }) => text.includes("NATIVE REPORT"))?.text).toMatch(
        /^Subagents that ran inside this thread stayed on the source machine\./,
      );
      expect(job.threads.find(({ threadId }) => threadId === tree.leaf.id)?.error).toMatch(/git/i);
      yield* linksFollow(a, c, b);
      yield* expectPlaces(tree, b, ["top", "sub", "near"]);

      yield* git(folder, ["init", "--quiet"]);
      yield* git(folder, ["commit", "--quiet", "--allow-empty", "-m", "start"]);
      yield* Effect.flatMap(a.moves, (move) => move.retry({ id: "move", threadId: tree.leaf.id }));
      yield* jobUntil(a, (now) => stateOf(now, tree.leaf) === "moved");
      yield* quiet(b, (yield* placesOf(tree, b)).get("leaf")!.id);
      yield* linksFollow(a, c, b);
      yield* expectPlaces(tree, b, moves);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a machine that is off is waited for, and until then every thread works on", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, tree } = yield* plant();
      yield* b.turnOff;
      yield* begin(a, planOf(tree, b, ["near", "leaf"]));
      const job = yield* jobUntil(a, ({ paused }) => paused);
      expect(job.threads.map(({ state }) => state)).toEqual(["waiting", "waiting"]);
      yield* say(a, tree.near.id, "Still here?");
      yield* finished(a, tree.near.id);
      yield* a.restart;
      yield* b.turnOn;
      const done = yield* jobUntil(a, isOver);
      expect(done.threads.map(({ state }) => state)).toEqual(["moved", "moved"]);
      expect(done.paused).toBe(false);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** Queues messages behind the running turn, held by the user or by a restart of the server. */
const queueHeld = Effect.fn("queueHeld")(function* (
  on: Machine,
  threadId: ThreadId,
  messages: Readonly<Record<string, "user" | "restart">>,
  /** Those queued before, which a restart held too. */
  earlier = 0,
) {
  for (const text of Object.keys(messages))
    yield* on.orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:hold:${text}`),
      threadId,
      messageId: `message:hold:${text}` as never,
      text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
    });
  const { runs } = yield* on.projections.getThreadRecords(threadId, ["runs"]);
  const by = [...Array.from({ length: earlier }, () => "restart"), ...Object.values(messages)];
  const occurredAt = yield* DateTime.now;
  yield* on.sink.write({
    events: runs.slice(-by.length).map((run, index) => ({
      id: EventId.make(`seed:hold:${run.id}`),
      type: "run.updated" as const,
      threadId,
      runId: run.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt,
      payload: {
        ...run,
        queueHeld: true,
        ...(by[index] === "restart" ? { queueHeldByRestart: true } : {}),
      },
    })),
  });
});
const heldAt = (on: Machine, id: ThreadId) =>
  Effect.map(on.projections.getThreadRecords(id, ["runs", "messages"]), ({ runs, messages }) =>
    runs
      .filter(({ status, queueHeld: isHeld }) => status === "queued" && isHeld === true)
      .map((run) => messages.find(({ runId }) => runId === run.id)?.text),
  );

/** Sends like the app does, which joins a running turn or starts one. */
const write = (on: Machine, threadId: ThreadId, text: string) =>
  on.orchestrator.dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:write:${text}`),
    threadId,
    messageId: MessageId.make(`message:write:${text}`),
    text,
    attachments: [],
    deliveryIntent: "auto",
    dispatchMode: { type: "start_immediately" },
  });
/** The turns this thread had, by what each was asked, oldest first. */
const askedIn = (on: Machine, id: ThreadId) =>
  Effect.map(on.projections.getThreadRecords(id, ["runs", "messages"]), ({ runs, messages }) =>
    runs
      .filter(({ status }) => status !== "queued" && status !== "cancelled")
      .toSorted((left, right) => left.ordinal - right.ordinal)
      .map((run) => messages.find((message) => message.id === run.userMessageId)?.text ?? ""),
  );
/** Each run is done, but for what the user holds. */
const nothingWaits = (on: Machine, id: ThreadId) =>
  until(on, id, ({ runs }) =>
    runs.every(
      ({ status, queueHeld }) => (status !== "queued" && status !== "running") || queueHeld,
    ),
  );
const endsOf = (texts: ReadonlyArray<string>, count: number) => texts.slice(-count);
const allAre = (job: FamilyMoveJob, state: FamilyMoveThreadState["state"]) =>
  job.threads.every((thread) => thread.state === state);

it.live("a message only a restart held does not start ahead of one the user holds", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, tree } = yield* plant();
      const release = yield* holdTurns(a);
      yield* say(a, tree.leaf.id, "A long one");
      yield* running(a, tree.leaf.id);
      yield* begin(a, planOf(tree, b, ["leaf"]));
      yield* jobUntil(a, (job) => stateOf(job, tree.leaf) === "finishing");
      yield* queueHeld(a, tree.leaf.id, { "Not yet": "user", "Only after that": "restart" });
      yield* release;
      yield* jobUntil(a, isOver);
      const { id } = (yield* placesOf(tree, b)).get("leaf")!;
      expect(yield* heldAt(b, id)).toEqual(["Not yet", "Only after that"]);
      expect(yield* Ref.get(b.turns)).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("all finish their turn before the first one leaves, and what waited goes along", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, tree } = yield* plant();
      yield* say(a, tree.sub.id, "Begin");
      yield* finished(a, tree.sub.id);
      const release = yield* holdTurns(a);
      // The user starts the move while the lead itself is in a turn.
      for (const { id } of [tree.top, tree.leaf, tree.near]) {
        yield* say(a, id, "A long one");
        yield* running(a, id);
      }
      yield* begin(a, planOf(tree, b, ["top", "sub", "leaf", "near"], "machine"));
      const isPaused = (job: FamilyMoveJob) =>
        stateOf(job, tree.leaf) === "finishing" &&
        stateOf(job, tree.near) === "finishing" &&
        stateOf(job, tree.sub) === "waiting" &&
        stateOf(job, tree.top) === "finishing";
      expect(yield* jobUntil(a, isPaused)).toMatchObject({ pauses: true, paused: false });
      yield* until(a, tree.top.id, ({ thread }) => thread.handoff?.state === "pending");
      // Nothing joins a turn or starts one, in a thread at work or in an idle one, lead or not.
      yield* write(a, tree.leaf.id, "And this");
      yield* write(a, tree.leaf.id, "Then that");
      yield* write(a, tree.sub.id, "For the lead");
      yield* queueHeld(a, tree.leaf.id, { "Not yet": "user" }, 2);
      // A restart of the server keeps the pause.
      yield* a.restart;
      yield* jobUntil(a, isPaused);
      expect(yield* askedIn(a, tree.sub.id)).toEqual(["Begin"]);
      yield* release;
      expect(allAre(yield* jobUntil(a, isOver), "moved")).toBe(true);
      const places = yield* placesOf(tree, b);
      const leaf = places.get("leaf")!.id;
      for (const id of [leaf, places.get("sub")!.id]) yield* nothingWaits(b, id);
      const { messages } = yield* b.projections.getThreadRecords(leaf, ["messages"]);
      for (const text of ["And this", "Then that"])
        expect(messages.filter((message) => message.text === text)).toMatchObject([
          { createdBy: "user" },
        ]);
      expect(yield* askedIn(b, leaf)).toEqual(["And this", "Then that"]);
      expect((yield* askedIn(b, places.get("sub")!.id))[0]).toBe("For the lead");
      expect(yield* askedIn(b, places.get("near")!.id)).toEqual([]);
      // What the user put on hold stays on hold.
      expect(yield* heldAt(b, leaf)).toEqual(["Not yet"]);
      expect(
        (yield* Ref.get(b.turns)).find(({ text }) => text.includes("And this"))?.text,
      ).toContain("A long one");
      // It asks after the one on hold, and the other machine would wait for that call to end.
      yield* a.turnOff;
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** Leaf, whose task is still open, and near are at work, and near has a message that waits. */
const atWork = Effect.fn("atWork")(function* () {
  const all = yield* plant(true);
  const { a, b, tree } = all;
  yield* say(a, tree.sub.id, "Begin");
  yield* finished(a, tree.sub.id);
  const release = yield* holdTurns(a);
  for (const { id } of [tree.leaf, tree.near]) {
    yield* say(a, id, "A long one");
    yield* running(a, id);
  }
  yield* begin(a, planOf(tree, b, ["top", "sub", "leaf", "near"], "machine"));
  yield* jobUntil(
    a,
    (job) =>
      stateOf(job, tree.leaf) === "finishing" &&
      stateOf(job, tree.near) === "finishing" &&
      stateOf(job, tree.top) === "waiting",
  );
  yield* until(a, tree.top.id, ({ thread }) => thread.handoff?.state === "pending");
  yield* write(a, tree.near.id, "And this");
  return { ...all, release };
});
const CUT = expect.stringContaining("Your last turn was cut off");

it.live("stopping the turns moves all at once, and each agent it cut off goes on there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, c, tree } = yield* atWork();
      // Near's turn waits for an approval, and leaf has a question that waits for no turn.
      const now = yield* DateTime.now;
      const asking = yield* a.projections.getThreadRecords(tree.near.id, [
        "runs",
        "providerThreads",
        "providerTurns",
      ]);
      const nodeId = asking.runs.find(({ status }) => status === "running")!.rootNodeId!;
      yield* a.sink.write({
        events: [
          {
            id: EventId.make("seed:approval"),
            type: "runtime-request.updated",
            threadId: tree.near.id,
            nodeId,
            occurredAt: now,
            payload: {
              id: RuntimeRequestId.make("request:approval"),
              nodeId,
              providerTurnId: asking.providerTurns.at(-1)!.id,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: asking.providerThreads.at(-1)!.providerSessionId!,
              },
              createdAt: now,
              resolvedAt: null,
            },
          },
          ...cardEvents(tree.leaf.id, RuntimeRequestId.make("card"), "Which color?", 99, now),
        ],
      });
      yield* Effect.flatMap(a.moves, (move) => move.stopTurns("move"));
      expect(allAre(yield* jobUntil(a, isOver), "moved")).toBe(true);
      const places = yield* placesOf(tree, b);
      const near = places.get("near")!.id;
      const leaf = places.get("leaf")!.id;
      yield* until(b, near, ({ runs }) => runs.length >= 2);
      yield* finished(b, near);
      yield* finished(b, leaf);
      expect(yield* askedIn(b, near)).toEqual([CUT, "And this"]);
      expect(yield* askedIn(b, leaf)).toEqual([CUT]);
      // The approval ended with its turn. The question came along and can still be answered.
      const requestsAt = (id: ThreadId) =>
        Effect.map(
          b.projections.getThreadRecords(id, ["runtimeRequests"]),
          ({ runtimeRequests }) => runtimeRequests,
        );
      expect(yield* requestsAt(near)).toEqual([]);
      expect(yield* requestsAt(leaf)).toMatchObject([{ kind: "user_input", status: "pending" }]);
      // Who was idle was not cut off.
      expect(yield* askedIn(b, places.get("top")!.id)).not.toContainEqual(CUT);
      yield* linksFollow(a, c, b);
      yield* expectPlaces(tree, b, ["top", "sub", "leaf", "near"]);
      // The task its parent gave it is done once that turn is, and did not end with the one cut off.
      const task = yield* until(b, places.get("sub")!.id, ({ subagents }) =>
        subagents.every(({ result }) => result !== null),
      );
      expect(task.subagents).toMatchObject([{ status: "completed", result: "Beta replied." }]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** A subagent that its provider runs for the latest turn there, and the roster that names it. */
const native = (on: Machine, id: ThreadId, status: "running" | "interrupted" | "completed") =>
  Effect.gen(function* () {
    const { runs, providerThreads } = yield* on.projections.getThreadRecords(id, [
      "runs",
      "providerThreads",
    ]);
    const run = runs.findLast((one) => one.status !== "queued")!;
    const own = providerThreads.at(-1)!;
    const now = yield* DateTime.now;
    const driver = ProviderDriverKind.make("claudeAgent");
    const nodeId = NodeId.make(`node:native:${id}`);
    const isDone = status !== "running";
    yield* on.sink.write({
      events: [
        {
          id: EventId.make(`seed:native:${id}:${DateTime.toEpochMillis(now)}`),
          type: "subagent.updated",
          threadId: id,
          runId: run.id,
          nodeId,
          driver,
          occurredAt: now,
          payload: {
            id: nodeId,
            threadId: id,
            runId: run.id,
            parentNodeId: run.rootNodeId!,
            origin: "provider_native",
            createdBy: "agent",
            driver,
            providerInstanceId: own.providerInstanceId,
            providerThreadId: own.id,
            childThreadId: null,
            nativeTaskRef: { driver, nativeId: "task", strength: "strong" },
            prompt: "Look around",
            title: null,
            model: null,
            status,
            result: null,
            startedAt: now,
            completedAt: isDone ? now : null,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`seed:roster:${id}:${DateTime.toEpochMillis(now)}`),
          type: "provider-thread.updated",
          threadId: id,
          driver,
          providerInstanceId: own.providerInstanceId,
          occurredAt: now,
          payload: {
            ...own,
            driver,
            pendingBackgroundTasks: isDone
              ? []
              : [{ taskId: "task", kind: "subagent", description: "Look around", runId: run.id }],
          },
        },
      ],
    });
  });

it.live("an agent whose subagents were stopped goes on there too, and its task with it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, c, tree } = yield* plant(true);
      const release = yield* holdTurns(a);
      for (const { id } of [tree.leaf, tree.near]) {
        yield* say(a, id, "A long one");
        yield* running(a, id);
        yield* native(a, id, "running");
      }
      // The turns end, and leaf's task stays open for its subagent. Near's was done before.
      yield* release;
      for (const { id } of [tree.leaf, tree.near]) {
        // The end of the turn clears the roster, which a live provider keeps.
        yield* until(
          a,
          id,
          ({ runs, providerThreads }) =>
            runs.every(({ status }) => status === "completed") &&
            (providerThreads.at(-1)?.pendingBackgroundTasks ?? []).length === 0,
        );
        yield* native(a, id, "running");
      }
      yield* begin(a, planOf(tree, b, ["top", "sub", "leaf", "near"], "machine"));
      const waits = yield* jobUntil(
        a,
        (job) => stateOf(job, tree.leaf) === "finishing" && stateOf(job, tree.near) === "finishing",
      );
      expect(waits.threads.filter(({ waitsFor }) => waitsFor === "subagents")).toHaveLength(2);
      yield* Effect.flatMap(a.moves, (move) => move.stopTurns("move"));
      for (const { id } of [tree.leaf, tree.near]) yield* native(a, id, "interrupted");
      expect(allAre(yield* jobUntil(a, isOver), "moved")).toBe(true);
      const places = yield* placesOf(tree, b);
      yield* linksFollow(a, c, b);
      const task = yield* until(b, places.get("sub")!.id, ({ subagents }) =>
        subagents.every(({ result }) => result !== null),
      );
      expect(task.subagents).toMatchObject([{ status: "completed", result: "Beta replied." }]);
      for (const name of ["leaf", "near"] as const) {
        const { id } = places.get(name)!;
        yield* finished(b, id);
        expect(yield* askedIn(b, id)).toEqual([
          expect.stringContaining("Your subagents were cut off"),
        ]);
      }
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a turn that ended by itself just before the stop keeps its answer for its parent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, c, tree, release } = yield* atWork();
      const { thread, runs } = yield* a.projections.getThreadRecords(tree.leaf.id, ["runs"]);
      const source = runs.at(-1)!.id;
      const ids = cutIds(source, "turn", "press");
      const { forkedFrom } = thread;
      // As `stopTurns` sends it, and then the turn is over before the stop gets there.
      yield* a.orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(ids.note),
          threadId: tree.leaf.id,
          messageId: MessageId.make(ids.message),
          text: "Your last turn was cut off",
          notification: {
            source: { kind: "system" },
            sourceRunId: source,
            outcome: "updated",
            summary: "Turn stopped",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
          senderThreadId: tree.leaf.id,
        })
        .pipe(
          Effect.provideService(CarriedMessage, {
            taskId: forkedFrom?.type === "node" ? forkedFrom.nodeId : undefined,
          }),
        );
      yield* release;
      expect(allAre(yield* jobUntil(a, isOver), "moved")).toBe(true);
      const places = yield* placesOf(tree, b);
      expect(yield* askedIn(b, places.get("leaf")!.id)).toEqual([]);
      yield* linksFollow(a, c, b);
      const task = yield* until(b, places.get("sub")!.id, ({ subagents }) =>
        subagents.every(({ result }) => result !== null),
      );
      expect(task.subagents).toMatchObject([{ status: "completed", result: "Alpha replied." }]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a stop that is refused leaves the parent the real answer, also with subagents", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, c, tree, release } = yield* atWork();
      yield* native(a, tree.leaf.id, "running");
      // Nothing can be stopped: the turn and its subagent both come to their end by themselves.
      yield* a.sql`CREATE TRIGGER no_stop BEFORE INSERT ON orchestration_command_receipts
        WHEN NEW.command_id LIKE 'command:family-move-cut:stop:%'
        BEGIN SELECT RAISE(ABORT, 'refused'); END`;
      yield* Effect.flatMap(a.moves, (move) => move.stopTurns("move"));
      const { runs } = yield* a.projections.getThreadRecords(tree.leaf.id, ["runs"]);
      expect(runs.at(-2)?.status).toBe("running");
      expect(runs.at(-1)?.status).toBe("queued");
      yield* release;
      yield* until(a, tree.leaf.id, (now) => now.runs.at(-2)?.status === "completed");
      yield* native(a, tree.leaf.id, "completed");
      expect(allAre(yield* jobUntil(a, isOver), "moved")).toBe(true);
      const places = yield* placesOf(tree, b);
      expect(yield* askedIn(b, places.get("leaf")!.id)).toEqual([]);
      yield* linksFollow(a, c, b);
      const task = yield* until(b, places.get("sub")!.id, ({ subagents }) =>
        subagents.every(({ result }) => result !== null),
      );
      expect(task.subagents).toMatchObject([{ status: "completed", result: "Alpha replied." }]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread archived during the pause stays, and so does what waited in it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, tree } = yield* plant();
      const release = yield* holdTurns(a);
      yield* say(a, tree.top.id, "A long one");
      yield* running(a, tree.top.id);
      yield* begin(a, planOf(tree, b, ["top", "sub", "leaf", "near"], "machine"));
      yield* until(a, tree.near.id, ({ thread }) => thread.handoff?.state === "pending");
      yield* write(a, tree.near.id, "And this");
      yield* a.orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("command:archive"),
        threadId: tree.near.id,
      });
      yield* release;
      const job = yield* jobUntil(a, isOver);
      expect(job.threads.find(({ threadId }) => threadId === tree.near.id)).toMatchObject({
        state: "failed",
        error: "Unarchive the thread to move it.",
      });
      for (const member of [tree.top, tree.sub, tree.leaf])
        expect(stateOf(job, member)).toBe("moved");
      expect((yield* placesOf(tree, b)).get("near")!.on).toBe(a);
      const { thread } = yield* a.projections.getThreadRecords(tree.near.id, []);
      expect(thread.archivedAt).not.toBeNull();
      expect(thread.handoff ?? null).toBeNull();
      expect(yield* askedIn(a, tree.near.id)).toEqual(["Begin"]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("an agent that was cut off goes on here when the move is stopped after all", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { net, a, b, tree, release } = yield* atWork();
      const goOn = yield* Deferred.make<void>();
      const leaving = yield* net.stopAt({
        tool: "t3_thread_import",
        when: "before",
        run: Deferred.await(goOn),
      });
      yield* Effect.flatMap(a.moves, (move) => move.stopTurns("move"));
      yield* leaving;
      yield* write(a, tree.top.id, "For the top");
      yield* Effect.flatMap(a.moves, (move) => move.stop("move"));
      yield* Deferred.succeed(goOn, undefined);
      const job = yield* jobUntil(a, isOver);
      // The one that had left already arrives, and is not paused there. The others go on here.
      expect(stateOf(job, tree.leaf)).toBe("moved");
      for (const member of [tree.top, tree.sub, tree.near])
        expect(stateOf(job, member)).toBe("stopped");
      yield* finished(b, (yield* placesOf(tree, b)).get("leaf")!.id);
      yield* release;
      yield* nothingWaits(a, tree.near.id);
      expect(endsOf(yield* askedIn(a, tree.near.id), 3)).toEqual(["A long one", CUT, "And this"]);
      yield* nothingWaits(a, tree.top.id);
      expect(
        (yield* askedIn(a, tree.top.id)).filter((text) => text === "For the top"),
      ).toHaveLength(1);
      for (const { id } of [tree.top, tree.sub, tree.near])
        expect((yield* a.projections.getThreadRecords(id, [])).thread.handoff ?? null).toBeNull();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a paused thread still starts what a turn of the family may wait for, and no more", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, tree } = yield* plant();
      const release = yield* holdTurns(a);
      yield* say(a, tree.near.id, "A long one");
      yield* running(a, tree.near.id);
      yield* begin(a, planOf(tree, b, ["top", "sub", "leaf", "near"], "machine"));
      for (const { id } of [tree.top, tree.sub, tree.leaf])
        yield* until(a, id, ({ thread }) => thread.handoff?.state === "pending");
      const send = (
        to: Member,
        text: string,
        more: {
          readonly messageId?: string;
          readonly senderThreadId?: ThreadId;
          readonly creationSource?: "provider";
          readonly notification?: OrchestrationV2Notification;
        },
      ) =>
        a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make(`command:send:${text}`),
          threadId: to.id,
          attachments: [],
          text,
          dispatchMode: { type: "queue_after_active" },
          ...more,
          messageId: MessageId.make(more.messageId ?? `message:send:${text}`),
        });
      const news = (childThreadId: ThreadId): OrchestrationV2Notification => ({
        source: { kind: "delegated_task", taskIds: [], childThreadId },
        outcome: "updated",
        summary: "News",
      });
      const before = (yield* askedIn(a, tree.top.id)).length;
      yield* write(a, tree.top.id, "From the user");
      yield* send(tree.top, "From an idle one", { senderThreadId: tree.sub.id });
      yield* send(tree.top, "A result", { notification: news(tree.leaf.id) });
      expect(yield* askedIn(a, tree.top.id)).toHaveLength(before);
      // Its child is blocked until it is answered, so this comes ahead of what waits.
      yield* send(tree.top, "A question", {
        messageId: "message:delegated-task-question:one",
        notification: news(tree.near.id),
      });
      yield* running(a, tree.top.id);
      expect((yield* askedIn(a, tree.top.id)).at(-1)).toBe("A question");
      // One whose turn runs may wait for the answer to what it sent.
      yield* send(tree.sub, "From one at work", { senderThreadId: tree.near.id });
      yield* running(a, tree.sub.id);
      // The turn above it may wait for this thread, and so for the command it left running.
      yield* send(tree.leaf, "A command is done", {
        creationSource: "provider",
        notification: { source: { kind: "command" }, outcome: "completed", summary: "Done" },
      });
      yield* running(a, tree.leaf.id);
      yield* release;
      expect(allAre(yield* jobUntil(a, isOver), "moved")).toBe(true);
      const top = (yield* placesOf(tree, b)).get("top")!.id;
      yield* until(b, top, ({ messages }) =>
        ["From the user", "From an idle one", "A result"].every(
          (text) => messages.filter((message) => message.text === text).length === 1,
        ),
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move its agent suggested waits for that turn, and only that agent goes on there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, tree } = yield* plant();
      const release = yield* holdTurns(a);
      yield* say(a, tree.near.id, "Move with everything");
      yield* running(a, tree.near.id);
      const handoff = yield* a.handoff;
      yield* handoff.propose(
        {
          environmentId: a.environmentId,
          requestNamespace: "test:suggest",
          thread: {
            threadId: tree.near.id,
            providerSessionId: ProviderSessionId.make("session"),
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { environmentId: b.environmentId, threads: "machine" },
      );
      const cardOf = Effect.map(
        a.projections.getThreadRecords(tree.near.id, ["turnItems"]),
        ({ turnItems }) => turnItems.find((item) => item.type === "handoff_request")!,
      );
      const card = yield* cardOf;
      expect(card).toMatchObject({ handoffStatus: "pending", threads: "machine" });
      const plan = planOf(tree, b, ["near", "leaf"]);
      yield* begin(a, {
        ...plan,
        threads: plan.threads.map((thread) =>
          thread.threadId === tree.near.id ? { ...thread, turnItemId: card.id } : thread,
        ),
      });
      yield* jobUntil(
        a,
        (job) => stateOf(job, tree.near) === "finishing" && stateOf(job, tree.leaf) === "waiting",
      );
      expect(yield* cardOf).toMatchObject({ handoffStatus: "accepted" });
      const nearIs = (state: FamilyMoveThreadState["state"]) =>
        jobUntil(a, (job) => stateOf(job, tree.near) === state);
      const retry = Effect.flatMap(a.moves, (move) =>
        move.retry({ id: "move", threadId: tree.near.id }),
      );
      // The card is answered once, however often the thread has to be asked again.
      yield* b.turnOff;
      yield* a.restart;
      yield* nearIs("waiting");
      yield* b.turnOn;
      yield* a.restart;
      yield* nearIs("finishing");
      yield* Effect.flatMap(a.moves, (move) => move.stop("move"));
      yield* retry;
      yield* nearIs("finishing");
      const folder = `${a.repo}-plain`;
      yield* (yield* FileSystem.FileSystem).makeDirectory(folder);
      const workIn = (path: string) => a.sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.worktreePath', ${path})
        WHERE thread_id = ${tree.near.id}`;
      yield* workIn(folder);
      yield* release;
      yield* nearIs("failed");
      yield* workIn(a.repo);
      yield* retry;
      yield* jobUntil(a, isOver);
      const places = yield* placesOf(tree, b);
      yield* finished(b, places.get("near")!.id);
      const turns = yield* Ref.get(b.turns);
      expect(turns).toHaveLength(1);
      expect(turns[0]?.text).toContain("Continue where it left off");
      // It said last that the move waits for the user, so this comes after its own words.
      const read = turns[0]!.text;
      expect(read.lastIndexOf("Alpha replied.")).toBeGreaterThan(0);
      expect(read.indexOf("The move is finished.")).toBeGreaterThan(
        read.lastIndexOf("Alpha replied."),
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("the pause ends where the destination goes off or the user stops, once and in order", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, c, tree, release } = yield* atWork();
      yield* write(a, tree.top.id, "For the top");
      yield* write(a, tree.top.id, "And more");
      const before = (yield* askedIn(a, tree.top.id)).length;
      yield* b.turnOff;
      // It asks again at once after a restart, rather than after its wait.
      yield* a.restart;
      const off = yield* jobUntil(
        a,
        ({ paused, threads }) => paused && threads.every(({ state }) => state === "waiting"),
      );
      expect(off.pauses).toBe(true);
      yield* running(a, tree.top.id);
      expect((yield* askedIn(a, tree.top.id)).slice(before)).toEqual(["For the top"]);
      yield* b.turnOn;
      yield* a.restart;
      yield* jobUntil(a, (job) => stateOf(job, tree.top) === "finishing");
      yield* write(a, tree.sub.id, "For the lead");
      yield* Effect.flatMap(a.moves, (move) => move.stop("move"));
      expect(allAre((yield* jobOn(a))!, "stopped")).toBe(true);
      yield* running(a, tree.sub.id);
      yield* release;
      for (const { id } of [tree.top, tree.sub, tree.leaf, tree.near]) yield* finished(a, id);
      expect((yield* askedIn(a, tree.top.id)).slice(before, before + 2)).toEqual([
        "For the top",
        "And more",
      ]);
      expect(endsOf(yield* askedIn(a, tree.near.id), 2)).toEqual(["A long one", "And this"]);
      yield* linksFollow(a, c, b);
      yield* expectPlaces(tree, b, []);
      // Continued later, only this one goes after all.
      yield* Effect.flatMap(a.moves, (move) => move.retry({ id: "move", threadId: tree.top.id }));
      yield* jobUntil(a, (now) => stateOf(now, tree.top) === "moved");
      const places = yield* placesOf(tree, b);
      expect(yield* noteAt(b, places.get("top")!.id)).toContain(
        `- "sub" stayed ${stayedOn(a, tree.sub.id)}, because the user stopped its move.`,
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a subagent inside a thread keeps the family waiting until it is done, and says so", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, tree } = yield* plant();
      const { providerThreads } = yield* a.projections.getThreadRecords(tree.leaf.id, [
        "providerThreads",
      ]);
      const own = providerThreads.at(-1)!;
      const works = (taskIds: ReadonlyArray<string>) =>
        Effect.flatMap(DateTime.now, (now) =>
          a.sink.write({
            events: [
              {
                id: EventId.make(`seed:subagents:${taskIds.length}`),
                type: "provider-thread.updated",
                threadId: tree.leaf.id,
                driver: own.driver,
                providerInstanceId: own.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...own,
                  pendingBackgroundTasks: taskIds.map((taskId) => ({
                    taskId,
                    kind: "subagent" as const,
                    description: "Look around",
                  })),
                },
              },
            ],
          }),
        );
      yield* works(["task"]);
      // It comes before the other one.
      yield* begin(a, planOf(tree, b, ["leaf", "near"]));
      const job = yield* jobUntil(a, (now) => stateOf(now, tree.leaf) === "finishing");
      expect(job.threads.find(({ threadId }) => threadId === tree.leaf.id)).toMatchObject({
        waitsFor: "subagents",
      });
      expect(stateOf(job, tree.near)).toBe("waiting");
      yield* works([]);
      expect((yield* jobUntil(a, isOver)).threads.map(({ state }) => state)).toEqual([
        "moved",
        "moved",
      ]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  { thread: "working", server: "goes on" },
  { thread: "working", server: "restarts" },
  { thread: "idle", server: "goes on" },
] as const)(
  "stopping also keeps the $thread thread that was just being asked, when the server $server",
  ({ thread, server }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { net, a, b, tree } = yield* plant();
        const release = yield* holdTurns(a);
        if (thread === "working") {
          yield* say(a, tree.leaf.id, "A long one");
          yield* running(a, tree.leaf.id);
        }
        const goOn = yield* Deferred.make<void>();
        const asking = yield* net.stopAt({
          tool: "t3_project_list",
          when: "before",
          run: Deferred.await(goOn),
        });
        yield* begin(a, planOf(tree, b, ["leaf"]));
        yield* asking;
        yield* Effect.flatMap(a.moves, (move) => move.stop("move"));
        if (server === "restarts") yield* a.restart;
        yield* Deferred.succeed(goOn, undefined);
        const job = yield* jobUntil(a, isOver);
        expect(stateOf(job, tree.leaf)).toBe("stopped");
        yield* release;
        yield* finished(a, tree.leaf.id);
        yield* expectPlaces(tree, b, []);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a tree that changed since the user looked starts nothing and says what changed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, tree } = yield* plant();
      const plan = planOf(tree, b, ["top", "near"]);
      const added = yield* adopt(a, tree.sub.id, "thread:added");
      expect(yield* Effect.flip(begin(a, plan))).toMatchObject({
        reason: "changed",
        threadIds: [added],
      });
      expect(yield* jobOn(a)).toBeUndefined();
      yield* expectPlaces(tree, b, []);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("says for each thread why it cannot go there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { net, a, b, c, tree } = yield* plant();
      const ask = (on: Machine, destination: Machine, ...members: ReadonlyArray<Member>) =>
        Effect.flatMap(on.moves, (moves) =>
          moves.inspect({
            destination: destination.environmentId,
            threadIds: members.map(({ id }) => id),
            leaves: false,
          }),
        ).pipe(Effect.map((all) => all.map(({ obstacle }) => obstacle?.code ?? null)));
      expect(yield* ask(a, b, tree.top, tree.leaf)).toEqual([null, null]);
      expect(yield* ask(c, a, tree.far)).toEqual(["not-linked"]);
      const d = yield* net.machine("Delta");
      yield* net.link(a, d, "read-only");
      expect(yield* ask(a, d, tree.near)).toEqual(["read-only"]);
      const old = yield* net.machine("Epsilon", { old: true });
      yield* net.link(a, old);
      expect(yield* ask(a, old, tree.sub, tree.leaf)).toEqual(["other", null]);
      yield* begin(a, planOf(tree, b, ["near"]));
      yield* jobUntil(a, isOver);
      yield* b.turnOff;
      expect(yield* ask(a, b, tree.near, tree.leaf)).toEqual(["moved", "offline"]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("names the threads on other machines, also those only another machine knows of", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { net, a, b, c, tree } = yield* plant();
      const elsewhere = (...members: ReadonlyArray<Member>) =>
        Effect.flatMap(a.moves, (moves) =>
          moves.inspect({
            destination: b.environmentId,
            threadIds: members.map(({ id }) => id),
            leaves: false,
          }),
        ).pipe(
          Effect.map((all) =>
            all.map(({ elsewhere }) => ({
              threads: elsewhere!.threads
                .map(({ threadId, parent, machine, linked }) => ({
                  threadId,
                  under: parent.threadId,
                  machine,
                  linked,
                }))
                .toSorted((left, right) => left.threadId.localeCompare(right.threadId)),
              unasked: elsewhere!.unasked.map(({ machine }) => machine),
            })),
          ),
        );
      const isAt = (on: Machine, threadId: ThreadId, under: ThreadId) => ({
        threadId,
        under,
        machine: on.name,
        linked: true,
      });
      const sorted = (...all: ReadonlyArray<ReturnType<typeof isAt>>) =>
        all.toSorted((left, right) => left.threadId.localeCompare(right.threadId));
      const far = isAt(c, tree.far.id, tree.top.id);
      const deep = isAt(c, tree.deep.id, tree.far.id);

      // An app put this one under the lead, so only its own machine knows.
      const placed = yield* createLead(c, "thread:placed");
      yield* c.orchestrator.dispatch({
        type: "thread.tag.set",
        commandId: CommandId.make("command:placed"),
        threadId: placed,
        tag: ledByTag(tree.top.id),
        tagged: true,
        leadParent: { ...at(a, tree.top.id), title: "Top" },
      });
      expect(yield* elsewhere(tree.top, tree.sub)).toEqual([
        { threads: sorted(far, deep, isAt(c, placed, tree.top.id)), unasked: [] },
        { threads: [], unasked: [] },
      ]);

      // One that moved on and got another lead there is no longer under this one, whatever the copy
      // it left behind says.
      const lent = yield* createLead(c, "thread:lent");
      const put = (on: Machine, threadId: ThreadId, lead: ThreadId, leadOn: Machine) =>
        on.orchestrator.dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make(`command:put:${threadId}`),
          threadId,
          tag: ledByTag(lead),
          tagged: true,
          leadParent: { ...at(leadOn, lead), title: "Lead" },
        });
      yield* put(c, lent, tree.top.id, a);
      const moved = yield* move(c, lent, b);
      yield* settle(a, b, c);
      const isNamed = Effect.map(elsewhere(tree.top), ([one]) =>
        one!.threads.some(({ threadId }) => threadId === moved),
      );
      expect(yield* isNamed).toBe(true);
      yield* put(b, moved, yield* createLead(b, "thread:other"), yield* net.machine("Delta"));
      expect(yield* isNamed).toBe(false);

      // Of a lead that moved from under its lead there is no record but the copy it left behind.
      yield* begin(a, planOf(tree, b, ["sub", "leaf"]));
      const job = yield* jobUntil(a, isOver);
      const placeOf = (member: Member) =>
        job.threads.find(({ threadId }) => threadId === member.id)!.to!.threadId;
      const sub = isAt(b, placeOf(tree.sub), tree.top.id);
      expect(yield* elsewhere(tree.top)).toEqual([
        {
          threads: sorted(
            far,
            deep,
            isAt(c, placed, tree.top.id),
            sub,
            isAt(b, placeOf(tree.leaf), sub.threadId),
          ),
          unasked: [],
        },
      ]);

      // A thread that came over a limited link asks nobody, and keeps no other from asking.
      const { thread } = yield* a.projections.getThreadRecords(tree.near.id, []);
      yield* a.sink.write({
        events: [
          {
            id: EventId.make("event:limited"),
            type: "thread.metadata-updated",
            threadId: thread.id,
            occurredAt: thread.updatedAt,
            payload: {
              ...thread,
              linkOrigin: { sessionId: "session", label: "Zeta", access: "auto" },
            },
          },
        ],
      });
      const [limited, free] = yield* elsewhere(tree.near, tree.top);
      expect(limited).toEqual({ threads: [], unasked: ["Beta", "Gamma"] });
      expect(free!.threads).toHaveLength(5);
      expect(free!.unasked).toEqual([]);

      // Over a link that only reads, nothing there can be told of a move.
      yield* net.link(a, c, "read-only");
      const [reading] = yield* elsewhere(tree.top);
      expect(reading!.threads.find(({ threadId }) => threadId === tree.far.id)!.linked).toBe(false);
      yield* net.link(a, c);

      // What this machine itself knows stays, and who could not be asked is said.
      yield* net.link(a, yield* net.machine("Epsilon", { old: true }));
      yield* b.turnOff;
      yield* c.turnOff;
      const [last] = yield* elsewhere(tree.top);
      expect(last!.threads).toEqual(sorted(far, sub));
      expect(last!.unasked.toSorted()).toEqual(["Beta", "Epsilon", "Gamma"]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a lead that its machine did not confirm stays, with what is below it, and the note says so",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { net, a, b, c, tree } = yield* plant();
        const d = yield* net.machine("Delta");
        yield* net.link(a, d);
        yield* net.link(d, b);
        const put = (on: Machine, threadId: ThreadId, lead: ThreadId, leadOn: Machine) =>
          on.orchestrator.dispatch({
            type: "thread.tag.set",
            commandId: CommandId.make(`command:put:${threadId}`),
            threadId,
            tag: ledByTag(lead),
            tagged: true,
            leadParent: { ...at(leadOn, lead), title: "Lead" },
          });
        const before = yield* createLead(a, "thread:middle");
        yield* put(a, before, tree.top.id, a);
        const middle = yield* move(a, before, c);
        yield* settle(a, b, c);
        yield* put(c, middle, yield* createLead(c, "thread:other"), c);
        const low = yield* createLead(d, "thread:low");
        yield* put(d, low, middle, c);
        const known = Effect.flatMap(a.moves, (moves) =>
          moves.inspect({ destination: b.environmentId, threadIds: [tree.top.id], leaves: false }),
        ).pipe(
          Effect.map(([one]) => ({
            names: one!
              .elsewhere!.threads.map(({ threadId }) => threadId)
              .filter((id) => id === middle || id === low),
            isAnswered: one!.elsewhere!.answered.includes(c.environmentId),
          })),
        );
        expect(yield* known).toEqual({ names: [], isAnswered: true });
        // Only the copy it left behind can say something of it now, and that is old.
        yield* c.turnOff;
        expect(yield* known).toEqual({ names: [middle, low], isAnswered: false });

        const { thread } = yield* d.projections.getThreadRecords(low, []);
        const stays = { isLead: true, moves: false };
        const top = at(a, tree.top.id);
        const asShown = planOf(tree, b, ["top", "sub", "leaf", "near"], "everywhere");
        const plan: FamilyMovePlan = {
          ...asShown,
          threads: [
            ...asShown.threads,
            {
              ...at(c, middle),
              ...stays,
              title: "Middle",
              machine: c.name,
              parent: top,
              pointer: "",
              unconfirmed: true,
            },
            {
              ...at(d, low),
              ...stays,
              title: "Low",
              machine: d.name,
              parent: at(c, middle),
              pointer: familyPointer(thread),
            },
            // The destination may be too old or too slow to say anything of a thread there.
            {
              ...at(b, ThreadId.make("thread:there")),
              ...stays,
              title: "There",
              machine: b.name,
              parent: top,
              pointer: "",
              unconfirmed: true,
            },
          ],
        };
        const check = (threads: FamilyMovePlan["threads"]) =>
          Effect.flatMap(d.moves, (moves) =>
            moves.start({ plan: { ...plan, threads }, check: true }),
          );
        // Its machine agrees only while the list names it.
        expect(
          (yield* Effect.flip(check(plan.threads.filter(({ title }) => title !== "Low")))).reason,
        ).toBe("changed");
        yield* check(plan.threads);
        yield* begin(a, plan);
        const job = yield* jobUntil(a, isOver);
        expect(new Set(job.threads.map(({ state }) => state))).toEqual(new Set(["moved"]));
        const arrived = (yield* placesOf(tree, b)).get("top")!.id;
        yield* quiet(b, arrived);
        const lines = yield* noteAt(b, arrived);
        expect(lines).toContain(
          `- "Middle" was last known ${stayedOn(c, middle)}, which did not confirm that it is still there under the same thread.`,
        );
        expect(lines).toContain(`- "Low", under "Middle", stayed ${stayedOn(d, low)}.`);
        expect(lines).toContain(
          `- "There" was last known ${stayedOn(b, ThreadId.make("thread:there"))}, which did not confirm that it is still there under the same thread.`,
        );
        const { messages } = yield* b.projections.getThreadRecords(arrived, ["messages"]);
        expect(messages.map(({ text }) => text).join("\n")).toContain(
          "Only one that its machine did not confirm, and those under it, may belong to another thread by now.",
        );
        expect((yield* d.projections.getThreadRecords(low, [])).thread.handoff ?? null).toBeNull();
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([{ link: "a steady link" }, { link: "a link that drops" }])(
  "a parent over $link gets the answer of the turn that goes on, and only that",
  ({ link }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { net, a, b, c, tree } = yield* plant();
        const releaseTop = yield* holdTurns(a);
        const releaseChild = yield* holdTurns(c);
        yield* say(a, tree.top.id, "Ask again");
        yield* running(a, tree.top.id);
        const { child, taskId } = yield* delegate(a, tree.top.id, c, "extra");
        yield* releaseTop;
        yield* quiet(a, tree.top.id);
        yield* running(c, child);
        const { thread } = yield* c.projections.getThreadRecords(child, []);
        const plan = planOf(tree, b, [], "own");
        const moved: FamilyMovePlan["threads"][number] = {
          ...at(c, child),
          title: "extra",
          machine: c.name,
          parent: at(a, tree.top.id),
          isLead: false,
          pointer: familyPointer(thread),
          moves: true,
        };
        yield* begin(c, { ...plan, threads: [...plan.threads, moved] });
        yield* jobUntil(c, (job) => job.threads[0]?.state === "finishing");
        // Just when the parent's machine asks whether the turn that was stopped goes on.
        const dropped =
          link === "a link that drops"
            ? yield* net.stopAt({
                tool: "t3_thread_family",
                when: "before",
                change: "where",
                run: Effect.fail(
                  new OrchestratorMcpFailure({ code: "orchestration_error", message: "Gone." }),
                ),
              })
            : Effect.void;
        yield* Effect.flatMap(c.moves, (move) => move.stopTurns("move"));
        yield* dropped;
        yield* jobUntil(c, isOver);
        yield* releaseChild;
        yield* linksFollow(a, c, b);
        const isTold = 'Delegated task "extra"';
        const { messages, subagents } = yield* until(a, tree.top.id, ({ messages }) =>
          messages.some(({ text }) => text.startsWith(isTold)),
        );
        expect(subagents.find(({ id }) => id === taskId)).toMatchObject({
          status: "completed",
          result: "Beta replied.",
        });
        expect(messages.filter(({ text }) => text.startsWith(isTold))).toHaveLength(1);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);
