import { EnvironmentId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import { leadAskKind } from "@t3tools/shared/leadAskKind";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { expect, it, vi } from "vite-plus/test";

import { cardAnswersAtom, openCardRequests, withCardAnswers } from "./cardAnswerState.ts";
import {
  cardRefusalAtom,
  createCardAnswers,
  decodeCardAnswer,
  encodeCardAnswer,
} from "./cardAnswers.ts";
import { cardDraftsAtom } from "./needsYou.ts";
import { requestsFromRow } from "./openRequests.ts";
import { v2ThreadId, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const environmentId = EnvironmentId.make("env");
const thread = { environmentId, threadId: v2ThreadId };
const createdAt = "2026-12-27T19:51:25.000Z";
const open = (id: string) => ({
  id: RuntimeRequestId.make(`ask-user:${id}`),
  kind: "user_input" as const,
  createdAt,
  responseCapability: { type: "message" as const },
  responseMode: "message" as const,
  questions: [
    {
      id: "answer",
      header: "Question",
      question: "Keep both?",
      options: [{ label: "Keep both", description: "As today" }],
    },
  ],
});
const drafts = { answer: { customAnswer: "Dark is an option" } };
const OVER = "Not sent: this question was already answered or taken back.";
const answers = { answer: "Dark is an option" };

type Run = Parameters<typeof createCardAnswers>[0]["run"];
const accepted: Run = async () => AsyncResult.success(undefined);
const refusing: Run = async () =>
  AsyncResult.failure(
    Cause.fail(
      Object.assign(new Error("Runtime request ask-user:one is resolved."), {
        _tag: "OrchestrationDispatchCommandError",
      }),
    ),
  );

function setup(run: Run, over: { saved?: Array<string>; connected?: boolean } = {}) {
  const registry = AtomRegistry.make();
  const saved = over.saved ?? [];
  const phase = Atom.make<"connected" | "reconnecting">(
    over.connected === false ? "reconnecting" : "connected",
  ).pipe(Atom.keepAlive);
  const listed = Atom.make(["one", "two"]).pipe(Atom.keepAlive);
  const threadThere = { value: true };
  const stranded = vi.fn();
  const sent = vi.fn(run);
  const cards = createCardAnswers({
    registry,
    load: async () => saved.flatMap((json) => decodeCardAnswer(json) ?? []),
    save: async (waiting) => {
      saved.splice(0, saved.length, ...waiting.map((answer) => encodeCardAnswer(answer)));
    },
    shellStatusAtom: () => Atom.make("live" as const),
    connectionPhaseAtom: () => phase,
    mayAnswerAtom: () => Atom.make(true),
    run: sent,
    messages: async () => mSource,
    hasThread: () => threadThere.value,
    stranded,
    randomId: (() => {
      let next = 0;
      return () => `press-${(next += 1)}`;
    })(),
  });
  // What the thread's row and its details still list; both lag behind the server.
  const row = () => {
    const requests = registry.get(listed).map(open);
    const snapshot = {
      threads: [
        {
          ...v2ThreadShell,
          pendingRuntimeRequest:
            requests[0] === undefined
              ? null
              : {
                  id: requests[0].id,
                  kind: "user_input",
                  createdAt: DateTime.makeUnsafe(createdAt),
                  blocking: false,
                  open: requests,
                },
        },
      ],
    } as unknown as OrchestrationV2ShellSnapshot;
    return withCardAnswers(environmentId, snapshot, registry.get(cardAnswersAtom)).threads[0]!;
  };
  const shown = () =>
    (
      openCardRequests(
        thread,
        requestsFromRow(registry.get(listed).map(open)),
        registry.get(cardAnswersAtom),
        requestsFromRow,
      ).userCards ?? []
    ).map(({ requestId }) => requestId.replace("ask-user:", ""));
  const card = (id: string) => requestsFromRow([open(id)]).userCards![0]!;
  return { registry, saved, phase, listed, threadThere, stranded, sent, cards, row, shown, card };
}

const inRow = (row: ReturnType<ReturnType<typeof setup>["row"]>) =>
  (row.pendingRuntimeRequest?.open ?? []).map(({ id }) => id.replace("ask-user:", ""));

it("closes the card at the press, everywhere, long before the server answers", async () => {
  let finish = () => {};
  const { cards, card, row, shown, sent, saved, listed, registry } = setup(
    () => new Promise((resolve) => (finish = () => resolve(AsyncResult.success(undefined)))),
  );
  cards.answer(thread, card("one"), answers, drafts);
  expect(shown()).toEqual(["two"]);
  expect(inRow(row())).toEqual(["two"]);
  expect(row().pendingRuntimeRequest?.id).toBe("ask-user:two");
  cards.answer(thread, card("two"), { answer: "Keep both" }, {});
  expect(shown()).toEqual([]);
  // Nothing left for the count, the list or the lead's status.
  expect(leadAskKind(row())).toBeNull();

  // Pressed again before anything arrived: one command.
  cards.answer(thread, card("one"), answers, drafts);
  await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
  expect(sent.mock.calls[0]![0]).toMatchObject({ requestId: "ask-user:one", answers });
  finish();
  await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(2));
  finish();
  await vi.waitFor(() => expect(saved).toEqual([]));
  // Accepted, and the row still lags behind.
  expect(shown()).toEqual([]);
  registry.set(listed, []);
  expect(row().pendingRuntimeRequest).toBeNull();
  expect(sent).toHaveBeenCalledTimes(2);
});

it("brings the card back with its text and the reason when the server refuses", async () => {
  const { cards, card, shown, registry, sent, row } = setup(refusing);
  cards.answer(thread, card("one"), answers, drafts);
  await vi.waitFor(() => expect(shown()).toEqual(["one", "two"]));
  expect(registry.get(cardRefusalAtom("ask-user:one"))).toBe(OVER);
  expect(registry.get(cardDraftsAtom("ask-user:one"))).toEqual(drafts);
  expect(inRow(row())).toEqual(["one", "two"]);

  sent.mockImplementation(accepted);
  cards.answer(thread, card("one"), answers, drafts);
  expect(registry.get(cardRefusalAtom("ask-user:one"))).toBeNull();
  await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(2));
  // A new press is a new command, or the server would repeat its refusal.
  expect(sent.mock.calls[0]![0].commandId).not.toBe(sent.mock.calls[1]![0].commandId);
});

it("keeps a refused answer on a card even when its question is gone", async () => {
  const { cards, card, shown, registry, listed, row } = setup(refusing);
  cards.answer(thread, card("one"), answers, drafts);
  registry.set(listed, []);
  await vi.waitFor(() => expect(shown()).toEqual(["one"]));
  expect(leadAskKind(row())).toBe("question");
  expect(row().pendingRuntimeRequest?.userOnly).toBe(true);
  // Taken down, it stays gone although the server refuses that as well.
  cards.answer(thread, card("one"), null, {});
  expect(shown()).toEqual([]);
  await vi.waitFor(() => expect(registry.get(cardRefusalAtom("ask-user:one"))).toBe(OVER));
  expect(shown()).toEqual([]);
  expect(row().pendingRuntimeRequest).toBeNull();
});

it("shows a refused answer without a card when the thread is gone too", async () => {
  const { cards, card, threadThere, stranded } = setup(refusing);
  threadThere.value = false;
  cards.answer(thread, card("one"), answers, drafts);
  await vi.waitFor(() => expect(stranded).toHaveBeenCalledTimes(1));
  expect(stranded).toHaveBeenCalledWith(
    "Answer not sent: its thread was deleted",
    "Keep both?\n\nDark is an option",
  );
});

it("sends an answer by itself once the server is back, also after the app was closed", async () => {
  const saved: Array<string> = [];
  const first = setup(accepted, { saved, connected: false });
  first.cards.answer(thread, first.card("one"), answers, drafts);
  await vi.waitFor(() => expect(saved).toHaveLength(1));
  expect(first.shown()).toEqual(["two"]);
  expect(first.sent).not.toHaveBeenCalled();

  const second = setup(accepted, { saved, connected: false });
  second.cards.start();
  await vi.waitFor(() => expect(second.shown()).toEqual(["two"]));
  second.registry.set(second.phase, "connected");
  await vi.waitFor(() => expect(saved).toEqual([]));
  expect(second.sent).toHaveBeenCalledTimes(1);
  expect(second.sent.mock.calls[0]![0]).toMatchObject({ requestId: "ask-user:one", answers });
});

it("repeats the same command when the connection drops on the way", async () => {
  vi.useFakeTimers();
  try {
    const { cards, card, sent, shown, saved } = setup(accepted);
    sent.mockImplementationOnce(async () => AsyncResult.failure(Cause.interrupt()));
    cards.answer(thread, card("one"), answers, drafts);
    await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
    expect(shown()).toEqual(["two"]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sent).toHaveBeenCalledTimes(2);
    // The server answers a repeated command with its first outcome, so nothing counts twice.
    expect(sent.mock.calls[1]![0].commandId).toBe(sent.mock.calls[0]![0].commandId);
    await vi.waitFor(() => expect(saved).toEqual([]));
  } finally {
    vi.useRealTimers();
  }
});
