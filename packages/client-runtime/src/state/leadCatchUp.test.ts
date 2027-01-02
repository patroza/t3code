import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  awayTag,
  breakTag,
  caughtUpTag,
  catchUpRetryTag,
  LEAD_THREAD_TAG,
} from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { createLeadCatchUp } from "./leadCatchUp.ts";
import { v2ThreadId, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const environmentId = EnvironmentId.make("here");
const ref = { environmentId, threadId: v2ThreadId };
const HOUR = 3_600_000;
const left = Date.parse("2026-12-26T22:40:00.000Z");
const back = left + 8 * HOUR;
const night = breakTag({ startMs: left, leftMs: left, backMs: back });
const newId = () => "id";
const message = { text: "Catch me up", creationSource: "web" as const };
const at = (ms: number) => DateTime.makeUnsafe(ms);

beforeEach(() => {
  vi.useFakeTimers({ now: back + 60_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

function setup(isLead = true) {
  const sent: Array<OrchestrationV2Command> = [];
  const results: Array<AsyncResult.AsyncResult<unknown, unknown>> = [];
  const snapshot = Atom.make<OrchestrationV2ShellSnapshot | null>(null);
  const registry = AtomRegistry.make();
  const show = (tags: ReadonlyArray<string>, over: Partial<OrchestrationV2ThreadShell> = {}) =>
    registry.set(snapshot, {
      threads: [{ ...v2ThreadShell, tags: [LEAD_THREAD_TAG, ...tags], ...over }],
    } as unknown as OrchestrationV2ShellSnapshot);
  const isLeadAtom = Atom.make(isLead);
  const catchUp = createLeadCatchUp({
    isLeadAtom: () => isLeadAtom,
    snapshotAtom: () => snapshot,
    dispatch: async (_registry, _environmentId, command) => {
      sent.push(command);
      return results.shift() ?? AsyncResult.success(undefined);
    },
  });
  const offer = () => registry.get(catchUp.catchUpOfferAtom(ref));
  const ask = () => catchUp.catchUp(registry, ref, message);
  const ids = () => sent.map((command) => "messageId" in command && command.messageId);
  show([night, awayTag(left)]);
  return { ...catchUp, registry, sent, results, show, offer, ask, ids };
}

it("offers a catch-up for four hours after the return, whatever the user writes", () => {
  const lead = setup();
  registry(lead);
  lead.show([night, awayTag(left)], { latestUserAuthoredMessageAt: at(back + 30_000) });
  expect(lead.offer()).toEqual({ sinceMs: left, awayMs: 8 * HOUR });
  vi.advanceTimersByTime(4 * HOUR);
  expect(lead.offer()).toBeNull();
  // Lead threads switched off, or an ordinary thread.
  expect(setup(false).offer()).toBeNull();
});

/** Keeps the offer mounted, as the app does. */
const registry = (lead: ReturnType<typeof setup>) =>
  lead.registry.mount(lead.catchUpOfferAtom(ref));

it("keeps the older rule for a server that records no break", async () => {
  const lead = setup();
  lead.show([awayTag(left)], { latestUserAuthoredMessageAt: at(left - 1) });
  expect(lead.offer()).toEqual({ sinceMs: left, awayMs: null });
  lead.show([awayTag(left)], { latestUserAuthoredMessageAt: at(left + 1) });
  expect(lead.offer()).toBeNull();
  await lead.ask();
  expect(lead.ids()[0]).toContain(`catch-me-up:${left + 1}:`);
});

it("sends one message for any number of taps, and a new one after an attempt failed", async () => {
  const lead = setup();
  await Promise.all([lead.ask(), lead.ask()]);
  // Writing after the tap does not make it another summary.
  lead.show([night], { latestUserAuthoredMessageAt: at(back + 90_000) });
  await lead.ask();
  expect(lead.sent).toHaveLength(1);
  expect(lead.sent[0]).toMatchObject({
    type: "message.dispatch",
    commandId: lead.ids()[0],
    text: "Catch me up",
    dispatchMode: { type: "queue_after_active" },
  });
  expect(lead.ids()[0]).toContain(`catch-me-up:${left}:`);
  expect(lead.offer()).toBeNull();
  // Another device names the same one.
  const other = setup();
  await other.ask();
  expect(other.ids()).toEqual(lead.ids());

  lead.show([night, awayTag(left), catchUpRetryTag(back + 100_000)]);
  expect(lead.offer()).not.toBeNull();
  await lead.ask();
  expect(new Set(lead.ids()).size).toBe(2);
});

it("offers it again when the message could not be sent, as a new command", async () => {
  const lead = setup();
  lead.results.push(AsyncResult.fail("offline"));
  await lead.ask();
  expect(lead.offer()).not.toBeNull();
  await lead.ask();
  expect(new Set(lead.sent.map((command) => command.commandId)).size).toBe(2);
});

it("dismisses the offer everywhere, and the menu still asks about that break", async () => {
  const lead = setup();
  await lead.dismissCatchUp(lead.registry, ref, newId);
  expect(lead.sent).toMatchObject([{ type: "thread.tag.set", tag: awayTag(left), tagged: false }]);
  expect(lead.offer()).toBeNull();
  await lead.ask();
  expect(lead.ids()[1]).toContain(`catch-me-up:${left}:`);
});

it("starts the next one at the last summary the user got", async () => {
  const lead = setup();
  lead.show([caughtUpTag(left - 9 * HOUR), night, awayTag(left)]);
  await lead.ask();
  expect(lead.ids()[0]).toContain(`catch-me-up:${left - 9 * HOUR}:`);
});
