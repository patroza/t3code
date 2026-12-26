import {
  CommandId,
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { createLeadQuickAdd, type QuickAddSource, quickAddTurn } from "./leadQuickAdd.ts";
import {
  createLeadQuickAddOutbox,
  type SendOutcome,
  type WaitingMessage,
} from "./leadQuickAddOutbox.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const here = EnvironmentId.make("here");
const wroteAt = (hour: number) => DateTime.makeUnsafe(`2026-12-25T${hour}:00:00.000Z`);
const source = (
  id: string,
  hour: number,
  machine = "here",
  over: Partial<OrchestrationV2ThreadShell> = {},
): QuickAddSource => ({
  environmentId: EnvironmentId.make(machine),
  machine,
  shell: {
    ...v2ThreadShell,
    id: ThreadId.make(id),
    title: id,
    latestUserAuthoredMessageAt: wroteAt(hour),
    ...over,
  },
});

const quickAddOver = (sourcesAtom: Atom.Atom<ReadonlyArray<QuickAddSource>>) =>
  createLeadQuickAdd({ sourcesAtom, connectedAtom: () => Atom.make(true) });

it("sends to the lead the user wrote to last, and stays there while the box is open", () => {
  const sources = Atom.make([source("shop", 10), source("infra", 12)]);
  const registry = AtomRegistry.make();
  const quickAdd = quickAddOver(sources);
  const target = () => registry.get(quickAdd.targetAtom)?.title ?? null;

  quickAdd.opened(registry, false);
  expect(target()).toBe("infra");
  // The user answers another lead on their phone while they type here.
  registry.set(sources, [source("shop", 14), source("infra", 12)]);
  expect(target()).toBe("infra");

  // Closed by accident with text in it: the draft keeps its lead. An empty box starts afresh.
  quickAdd.opened(registry, true);
  expect(target()).toBe("infra");
  quickAdd.opened(registry, false);
  expect(target()).toBe("shop");

  const infra = { environmentId: here, threadId: ThreadId.make("infra") };
  quickAdd.pick(registry, infra);
  quickAdd.sent(registry, infra, DateTime.toEpochMillis(wroteAt(15)));
  // The message still waits, so only this device knows that infra was used last.
  quickAdd.opened(registry, false);
  expect(target()).toBe("infra");
});

it("never moves a draft to another lead when its own is gone, and names machines only when needed", () => {
  const sources = Atom.make([source("shop", 10), source("infra", 12, "laptop")]);
  const registry = AtomRegistry.make();
  const quickAdd = quickAddOver(sources);
  const machines = () => registry.get(quickAdd.leadsAtom).map(({ machine }) => machine);
  quickAdd.opened(registry, false);
  expect(machines()).toEqual(["laptop", "here"]);
  registry.set(sources, [source("shop", 10)]);
  expect(registry.get(quickAdd.targetAtom)).toBeNull();
  expect(machines()).toEqual([null]);
  registry.set(sources, []);
  quickAdd.opened(registry, false);
  expect(registry.get(quickAdd.targetAtom)).toBeNull();
});

it("treats a busy lead as its own composer does", () => {
  const run = RunId.make("run");
  const mode = (status: OrchestrationV2ThreadShell["status"], followUp: "queue" | "steer") => {
    const over = status === "idle" ? {} : { status, latestRunId: run, activeRunId: run };
    return quickAddTurn(here, source("shop", 10, "here", over).shell, followUp).dispatchMode;
  };
  expect(mode("idle", "steer")).toBe("auto");
  expect(mode("running", "steer")).toBe("steer");
  expect(mode("running", "queue")).toBe("queue");
  expect(mode("starting", "steer")).toBe("queue");
});

it("waits for the thread lists when a share opens the app, but not for long", async () => {
  const sources = Atom.make<ReadonlyArray<QuickAddSource>>([]).pipe(Atom.keepAlive);
  const loaded = Atom.make(false).pipe(Atom.keepAlive);
  const registry = AtomRegistry.make();
  const { hasLeads } = quickAddOver(sources);
  const arrives = hasLeads(registry, loaded);
  registry.set(sources, [source("shop", 10)]);
  await expect(arrives).resolves.toBe(true);

  registry.set(sources, []);
  const never = hasLeads(registry, loaded);
  await settled(1_500);
  await expect(never).resolves.toBe(false);
  registry.set(loaded, true);
  await expect(hasLeads(registry, loaded)).resolves.toBe(false);
});

interface Note extends WaitingMessage {
  readonly text: string;
}
const note = (text: string, thread = "shop"): Note => ({
  environmentId: here,
  threadId: ThreadId.make(thread),
  messageId: MessageId.make(text),
  commandId: CommandId.make(`command-${text}`),
  text,
});

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});
const settled = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

function makeOutbox(disk: { saved: ReadonlyArray<Note> }, online: Atom.Writable<boolean>) {
  const registry = AtomRegistry.make();
  // Like the server: a command id it has seen is answered with the first outcome.
  const received = new Map<string, string>();
  const refused: Array<string> = [];
  const discarded: Array<string> = [];
  const answers: Array<SendOutcome> = [];
  const make = (over: Partial<Parameters<typeof createLeadQuickAddOutbox<Note>>[0]> = {}) =>
    createLeadQuickAddOutbox<Note>({
      registry,
      load: async () => disk.saved,
      save: async (messages) => {
        disk.saved = messages;
      },
      readyAtom: () => online,
      send: async (message) => {
        const answer = answers.shift() ?? { _tag: "Sent" };
        if (answer._tag !== "Refused") received.set(message.commandId, message.text);
        return answer;
      },
      refused: (message, reason) => refused.push(`${message.text}: ${reason}`),
      discard: (message) => discarded.push(message.text),
      ...over,
    });
  return { registry, received, refused, discarded, answers, make };
}

it("keeps messages while the server is away, over a restart, and delivers each once in order", async () => {
  const disk = { saved: [] as ReadonlyArray<Note> };
  const online = Atom.make(false).pipe(Atom.keepAlive);
  const before = makeOutbox(disk, online);
  const outbox = before.make();
  await outbox.add(note("one"));
  await outbox.add(note("two"));
  await settled(60_000);
  expect(before.received.size).toBe(0);
  expect(disk.saved.map(({ text }) => text)).toEqual(["one", "two"]);

  // The app is closed and opened again; the answer to the first send is lost on the way.
  const after = makeOutbox(disk, online);
  after.answers.push({ _tag: "Retry" });
  const restarted = after.make();
  await restarted.start();
  after.registry.set(online, true);
  await settled();
  // The one behind it does not overtake it.
  expect([...after.received.values()]).toEqual(["one"]);
  // It may have arrived, so taking it back could double it.
  await expect(restarted.takeBack(MessageId.make("one"))).resolves.toBe(false);
  await settled(2_000);
  expect([...after.received.values()]).toEqual(["one", "two"]);
  expect(after.discarded).toEqual(["one", "two"]);
  expect(disk.saved).toEqual([]);
});

it("gives back what the server refuses and what the user takes out", async () => {
  const disk = { saved: [] as ReadonlyArray<Note> };
  const online = Atom.make(false).pipe(Atom.keepAlive);
  const app = makeOutbox(disk, online);
  app.answers.push({ _tag: "Refused", reason: "no such thread" });
  const outbox = app.make();
  await outbox.add(note("bad"));
  await outbox.add(note("other", "infra"));
  await expect(outbox.takeBack(MessageId.make("other"))).resolves.toBe(true);
  app.registry.set(online, true);
  await settled();
  expect(app.refused).toEqual(["bad: no such thread"]);
  expect(app.received.size).toBe(0);
  // Both are back with the user, files included.
  expect(app.discarded).toEqual([]);
  expect(disk.saved).toEqual([]);
});

it("fails the add when the message cannot be stored, and never overwrites an unread file", async () => {
  const disk = { saved: [note("old")] as ReadonlyArray<Note> };
  const app = makeOutbox(disk, Atom.make(false).pipe(Atom.keepAlive));
  const unreadable = app.make({ load: () => Promise.reject(new Error("locked")) });
  await expect(unreadable.add(note("new"))).rejects.toThrow("locked");
  const full = app.make({ save: () => Promise.reject(new Error("disk full")) });
  await expect(full.add(note("new"))).rejects.toThrow("disk full");
  expect(app.registry.get(full.waitingAtom).map(({ text }) => text)).toEqual(["old"]);
  expect(disk.saved.map(({ text }) => text)).toEqual(["old"]);
});

it("drops the messages of a machine that was removed", async () => {
  const disk = { saved: [note("one")] as ReadonlyArray<Note> };
  const app = makeOutbox(disk, Atom.make(false).pipe(Atom.keepAlive));
  await app.make().forget(here);
  expect(disk.saved).toEqual([]);
  expect(app.discarded).toEqual(["one"]);
});
