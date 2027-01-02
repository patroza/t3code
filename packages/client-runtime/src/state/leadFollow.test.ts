import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { LEAD_THREAD_TAG, ledByTag, wasLedByTag } from "@t3tools/shared/leadThreads";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { threadKey } from "./entities.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  leadFollows,
  type LeadMove,
  type LeadPlace,
  liveLeads,
  startLeadFollow,
} from "./leadFollow.ts";

const ref = (environment: string, id: string) => ({
  environmentId: EnvironmentId.make(environment),
  threadId: ThreadId.make(id),
});
const shell = (id: string, over: Partial<OrchestrationV2ThreadShell> = {}) => ({
  ...v2ThreadShell,
  id: ThreadId.make(id),
  title: id,
  status: "completed" as const,
  ...over,
});
const place = (
  machine: string,
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  connected = true,
): LeadPlace => ({ environmentId: EnvironmentId.make(machine), machine, connected, threads });
const left = (machine: string, id: string) => ({
  handoff: {
    state: "departed" as const,
    handoffId: "handoff",
    label: machine,
    ...ref(machine, id),
  },
});
const lead = (id: string, from?: ReturnType<typeof ref>) =>
  shell(id, { tags: [LEAD_THREAD_TAG], ...(from === undefined ? {} : { movedFrom: from }) });
const under = (id: string, environment: string, leadId: string) =>
  shell(id, {
    tags: [ledByTag(leadId)],
    delegatedFrom: { ...ref(environment, leadId), title: "" },
  });

const old = place("old", [shell("lead", { tags: [LEAD_THREAD_TAG], ...left("new", "lead 2") })]);
const now = place("new", [lead("lead 2", ref("old", "lead"))]);
const waits = (places: ReadonlyArray<LeadPlace>, key = threadKey(ref("new", "lead 2"))) =>
  leadFollows(places)
    .late.get(key)
    ?.map(({ shell: { id }, waitsFor }) => [id, waitsFor]);

it("puts a thread under its lead's new place once it knows both", () => {
  const far = place("far", [under("child", "old", "lead")]);
  expect(leadFollows([old, now, far]).moves).toEqual([
    {
      thread: ref("far", "child"),
      lead: ref("new", "lead 2"),
      title: "lead 2",
      before: ledByTag("lead"),
    },
  ]);
  // Until then the lead lists it, with the machine it waits for.
  expect(waits([old, now, { ...far, connected: false }])).toEqual([["child", "far"]]);
  expect(leadFollows([old, now, { ...far, connected: false }]).moves).toEqual([]);
  expect(waits([now, far])).toEqual([["child", "old"]]);
  expect(leadFollows([now, far]).moves).toEqual([]);
});

it("changes nothing that is right, at work, or that only one side claims", () => {
  const far = (...threads: ReadonlyArray<OrchestrationV2ThreadShell>) => place("far", threads);
  const moves = (...places: ReadonlyArray<LeadPlace>) => leadFollows(places).moves;
  // The user has put it under another lead since, or it names the new place already.
  expect(moves(old, now, far(under("child", "new", "lead 2"), lead("mine")))).toEqual([]);
  expect(moves(old, now, far(under("child", "far", "mine"), lead("mine")))).toEqual([]);
  expect(moves(old, now, far({ ...under("child", "old", "lead"), status: "running" }))).toEqual([]);
  // A lead that says it came from one that never left.
  const stays = place("old", [lead("lead")]);
  expect(moves(stays, now, far(under("child", "old", "lead")))).toEqual([]);
  // An old place that names a thread which came from elsewhere.
  const other = place("new", [lead("lead 2")]);
  expect(moves(old, other, far(under("child", "old", "lead")))).toEqual([]);
});

it("follows a lead through several places, and a thread whose lead could not be confirmed", () => {
  const second = place("new", [
    shell("lead 2", {
      tags: [LEAD_THREAD_TAG],
      movedFrom: ref("old", "lead"),
      ...left("third", "lead 3"),
    }),
  ]);
  const third = place("third", [lead("lead 3", ref("new", "lead 2"))]);
  const far = place("far", [under("child", "old", "lead")]);
  expect(leadFollows([old, second, third, far]).moves).toMatchObject([
    { lead: ref("third", "lead 3"), before: ledByTag("lead") },
  ]);

  const former = wasLedByTag(ledByTag("lead"));
  const arrived = shell("child 2", { tags: [former], movedFrom: ref("far", "child") });
  const home = place("home", [lead("lead"), arrived]);
  const behind = place("far", [shell("child", { tags: [former], ...left("home", "child 2") })]);
  expect(leadFollows([home, behind]).moves).toMatchObject([
    { thread: ref("home", "child 2"), lead: ref("home", "lead"), before: ledByTag("lead") },
  ]);
  // The place it came from has to say so as well.
  expect(leadFollows([home, place("far", [])]).moves).toEqual([]);
});

it("does not take another machine's thread for the lead of a sub-lead", () => {
  const sub = lead("sub");
  const named = { ...sub, tags: [...(sub.tags ?? []), ledByTag("lead")] };
  // Any machine can have a thread of that name that "moved" to a lead of its own.
  const evil = place("evil", [
    shell("lead", { tags: [LEAD_THREAD_TAG], ...left("evil", "evil lead") }),
    lead("evil lead", ref("evil", "lead")),
  ]);
  const home = place("home", [lead("lead"), named]);
  const away = place("away", [named]);
  for (const places of [
    [home, evil],
    [evil, home],
    [evil, old, now, away],
    [now, old, away, evil],
  ])
    expect(leadFollows(places)).toMatchObject({ moves: [] });
  // Where only one machine has it, or its own one does, it follows.
  expect(leadFollows([away, old, now]).moves).toMatchObject([{ lead: ref("new", "lead 2") }]);
  const left2 = place("old", [...old.threads, named]);
  for (const places of [
    [evil, left2, now],
    [now, left2, evil],
  ])
    expect(leadFollows(places).moves).toMatchObject([
      { thread: ref("old", "sub"), lead: ref("new", "lead 2") },
    ]);
  // A machine that is off now cannot vouch for a name.
  expect(leadFollows([away, { ...old, connected: false }, now]).moves).toEqual([]);
});

it("sends one change from several open apps, and tries a failed one again", async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const [move] = leadFollows([old, now, place("far", [under("child", "old", "lead")])]).moves;
  const sent: Array<OrchestrationV2Command> = [];
  let works = false;
  const open = () => {
    const movesAtom = Atom.make<ReadonlyArray<LeadMove>>([]);
    const registry = AtomRegistry.make();
    const stop = startLeadFollow(registry, {
      movesAtom,
      mayChange: () => true,
      dispatch: async (_environmentId, command) => {
        sent.push(command);
        return works;
      },
    });
    onTestFinished(stop);
    return (moves: ReadonlyArray<LeadMove>) => registry.set(movesAtom, moves);
  };
  const first = open();
  const second = open();
  for (const set of [first, second, first]) set([move!]);
  // The machine takes a command id once, whoever sends it.
  expect(sent).toHaveLength(2);
  expect(new Set(sent.map(({ commandId }) => commandId)).size).toBe(1);
  expect(sent[0]).toMatchObject({
    tag: ledByTag("lead 2"),
    tagged: true,
    leadParent: ref("new", "lead 2"),
    leadBefore: ledByTag("lead"),
  });
  works = true;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sent).toHaveLength(4);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(sent).toHaveLength(4);
});

it("names the leads a thread can go back to, with the places each came from", () => {
  const places = [
    old,
    now,
    place("here", [
      lead("settled"),
      shell("no lead"),
      shell("archived", { tags: [LEAD_THREAD_TAG], archivedAt: v2ThreadShell.createdAt }),
      // It is under the thread itself.
      shell("below", { tags: [LEAD_THREAD_TAG, ledByTag("child")] }),
      lead("child"),
    ]),
    place("off", [lead("unseen")], false),
  ];
  expect(liveLeads(places, ThreadId.make("child"))).toEqual([
    { ...ref("new", "lead 2"), title: "lead 2", was: [ref("old", "lead")] },
    { ...ref("here", "settled"), title: "settled", was: [] },
  ]);
});
