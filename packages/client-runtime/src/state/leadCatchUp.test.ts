import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { awayTag, catchUpMessageId, LEAD_THREAD_TAG } from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { createLeadCatchUp } from "./leadCatchUp.ts";
import { v2ThreadId, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const environmentId = EnvironmentId.make("here");
const ref = { environmentId, threadId: v2ThreadId };
const since = Date.parse("2026-12-24T18:00:00.000Z");
const newId = () => "id";
const message = { text: "Catch me up", creationSource: "web" as const };

function setup(isLead = true) {
  const sent: Array<OrchestrationV2Command> = [];
  const results: Array<AsyncResult.AsyncResult<unknown, unknown>> = [];
  const snapshot = Atom.make<OrchestrationV2ShellSnapshot | null>(null);
  const registry = AtomRegistry.make();
  const show = (over: Partial<OrchestrationV2ThreadShell>) =>
    registry.set(snapshot, {
      threads: [{ ...v2ThreadShell, tags: [LEAD_THREAD_TAG, awayTag(since)], ...over }],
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
  const offered = () => registry.get(catchUp.awaySinceAtom(ref));
  show({ latestUserAuthoredMessageAt: null });
  return { ...catchUp, registry, sent, results, show, offered };
}

it("offers a catch-up on a lead until the user writes", () => {
  const lead = setup();
  expect(lead.offered()).toBe(since);
  lead.show({ latestUserAuthoredMessageAt: DateTime.makeUnsafe(since - 1) });
  expect(lead.offered()).toBe(since);
  lead.show({ latestUserAuthoredMessageAt: DateTime.makeUnsafe(since + 1) });
  expect(lead.offered()).toBeNull();
  // Lead threads switched off, or an ordinary thread.
  expect(setup(false).offered()).toBeNull();
});

it("sends one message behind the lead's work for any number of taps", async () => {
  const lead = setup();
  await Promise.all([
    lead.catchUp(lead.registry, ref, message),
    lead.catchUp(lead.registry, ref, message),
  ]);
  await lead.catchUp(lead.registry, ref, message);
  // The ids name the moment, so a tap on another device is the same command to the server.
  const id = catchUpMessageId(v2ThreadId, since);
  expect(lead.sent).toHaveLength(1);
  expect(lead.sent[0]).toMatchObject({
    type: "message.dispatch",
    commandId: id,
    messageId: id,
    text: "Catch me up",
    dispatchMode: { type: "queue_after_active" },
  });
  expect(lead.offered()).toBeNull();
});

it("offers it again after a failure, as a new command", async () => {
  const lead = setup();
  lead.results.push(AsyncResult.fail("offline"));
  await lead.catchUp(lead.registry, ref, message);
  expect(lead.offered()).toBe(since);
  await lead.catchUp(lead.registry, ref, message);
  expect(new Set(lead.sent.map((command) => command.commandId)).size).toBe(2);
});

it("dismisses on every device by taking the tag off", async () => {
  const lead = setup();
  await lead.dismissCatchUp(lead.registry, ref, newId);
  expect(lead.sent).toMatchObject([{ type: "thread.tag.set", tag: awayTag(since), tagged: false }]);
  expect(lead.offered()).toBeNull();
});

it("goes back to the user's last message when they ask without having been away", async () => {
  const lead = setup();
  const wrote = since + 60_000;
  lead.show({ latestUserAuthoredMessageAt: DateTime.makeUnsafe(wrote) });
  await lead.catchUp(lead.registry, ref, message);
  expect(lead.sent).toMatchObject([{ messageId: catchUpMessageId(v2ThreadId, wrote) }]);
});
