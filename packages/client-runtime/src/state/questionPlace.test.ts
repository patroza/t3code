import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import { userCardId } from "@t3tools/shared/userCards";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  createPlaceFinder,
  type PlaceRequest,
  placeQuote,
  type PlaceSource,
  questionPlaceStep,
  quotePlace,
} from "./questionPlace.ts";
import { openCardText, withOpenCards } from "./openCardRow.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE, type EnvironmentThreadState } from "./threadState.ts";

type Row = PlaceSource["rows"][number];
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 27, 10, minute));
const row = (minute: number, item: object) =>
  ({ item: { startedAt: at(minute), updatedAt: at(minute), ...item } }) as unknown as Row;
const said = (id: string, minute: number) =>
  row(minute, { type: "assistant_message", id: `item-${id}`, messageId: id, text: `Text ${id}` });
const sent = (id: string, minute: number) =>
  row(minute, {
    type: "dynamic_tool",
    id,
    toolName: "mcp__t3-code__send_to_user",
    status: "completed",
    input: { message: id },
    output: { structuredContent: { sentMessage: id } },
  });
const CARD = userCardId("1");
const question = (minute: number, requestId = CARD) =>
  row(minute, { type: "user_input_request", id: `turn-item:${requestId}`, requestId });

const source = (rows: ReadonlyArray<Row>, over: Partial<PlaceSource> = {}): PlaceSource => ({
  rows,
  hidesWork: false,
  items: rows.map(({ item }) => item),
  hasUnloaded: false,
  hasGaps: false,
  ...over,
});
const asked = { requestId: CARD, askedAt: DateTime.toEpochMillis(at(10)) };
const placeIn = (...args: Parameters<typeof questionPlaceStep>) => {
  const step = questionPlaceStep(...args);
  return step._tag === "show" ? (step.place?.id ?? null) : step;
};

it("finds the message before the question, not the latest one", () => {
  const rows = [said("early", 1), said("details", 9), question(10), said("later", 30)];
  expect(placeIn(asked, source(rows), true)).toBe("details");
  // The card is placed by its own row: another machine's clock may be off.
  expect(placeIn({ ...asked, askedAt: 0 }, source(rows), true)).toBe("details");
  // A wait has no row of its own.
  expect(placeIn({ ...asked, requestId: null }, source(rows), true)).toBe("details");
  expect(placeIn({ requestId: null, askedAt: null }, source(rows), true)).toBe("later");
});

it("loads up to a question that is not loaded, however new the loaded messages are", () => {
  const rows = [said("wrong", 5), said("later", 30)];
  const items = [...rows.map(({ item }) => item), question(10, "asked-by-provider").item];
  expect(
    placeIn(
      { ...asked, requestId: "asked-by-provider" },
      source(rows, { hasUnloaded: true, items }),
      true,
    ),
  ).toEqual({ _tag: "load", throughEntryId: "turn-item:asked-by-provider" });
  // Answered by now, so its item is no longer kept.
  expect(placeIn(asked, source(rows, { hasUnloaded: true }), true)).toEqual({
    _tag: "load",
    throughEntryId: `turn-item:${CARD}`,
  });
  // The question is there, the message before it is on the next page.
  expect(
    placeIn(asked, source([question(10), said("later", 30)], { hasUnloaded: true }), true),
  ).toEqual({ _tag: "load" });
});

it("settles for the closest message when nothing more loads", () => {
  expect(placeIn(asked, source([said("later", 30)], { hasUnloaded: true }), false)).toBe("later");
  expect(placeIn(asked, source([]), true)).toBeNull();
});

it("finds a lead's message without loading the work around it", () => {
  const rows = [sent("details", 9), sent("later", 30)];
  const lead = { hidesWork: true, hasUnloaded: true };
  expect(placeIn(asked, source(rows, lead), true)).toBe("details");
  // A plain reply may leave the view with the question's turn loaded.
  expect(placeIn(asked, source([sent("details", 5), said("reply", 9)], lead), true)).toEqual({
    _tag: "load",
    throughEntryId: `turn-item:${CARD}`,
  });
  // With a stretch missing in between, there may be a closer one.
  expect(placeIn(asked, source(rows, { ...lead, hasGaps: true }), true)).toMatchObject({
    _tag: "load",
  });
});

const openCard = (minute: number, text: string) =>
  row(minute, {
    type: "user_input_request",
    id: `turn-item:${CARD}`,
    requestId: CARD,
    status: "waiting",
    questions: [{ id: "answer", header: "Question", question: text, options: [] }],
  });

it("leads to the question itself when the lead last wrote about another topic", () => {
  // The user asked about one thing, the lead answered that, then put up a card about another.
  const rows = [sent("The plan for the week", 9), openCard(10, "Repair the old printer?")];
  const lead = { hidesWork: true };
  expect(questionPlaceStep(asked, source(rows, lead), true)).toEqual({
    _tag: "show",
    place: { id: `turn-item:${CARD}`, text: "Repair the old printer?" },
  });
  // It is open but its row is not loaded: the loaded message is not taken for it.
  const items = rows.map(({ item }) => item);
  expect(placeIn(asked, source([rows[0]!], { ...lead, hasUnloaded: true, items }), true)).toEqual({
    _tag: "load",
    throughEntryId: `turn-item:${CARD}`,
  });
  // What led to it loads as well.
  expect(placeIn(asked, source([rows[1]!], { ...lead, hasUnloaded: true }), true)).toEqual({
    _tag: "load",
  });
});

it("shows an open card as a message the clients can find, until it is answered", () => {
  const rows = [sent("details", 9), openCard(10, "Repair the old printer?")] as never;
  const [before, shown] = withOpenCards(rows);
  expect(before).toBe(rows[0]);
  expect(shown!.item.id).toBe(`turn-item:${CARD}`);
  expect(shown!.item.type === "dynamic_tool" && sentMessageFromToolItem(shown!.item)).toBe(
    "Repair the old printer?",
  );
  // The timelines keep what they drew for a row that did not change.
  expect(withOpenCards(rows)[1]).toBe(shown);
  const answered = { ...openCard(10, "Repair the old printer?").item, status: "completed" };
  expect(openCardText(answered as never)).toBeNull();
  const none = [sent("details", 9)] as never;
  expect(withOpenCards(none)).toBe(none);
});

const thread = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("child") };
const finder = (initial: EnvironmentThreadState) => {
  const state = Atom.make(initial);
  const registry = AtomRegistry.make();
  const loadEarlier = vi.fn();
  const find = createPlaceFinder({
    stateAtom: () => state,
    viewAtom: () => Atom.make("all" as const),
    sinceAtom: () => Atom.make(null),
    earlierMessagesAtom: () => Atom.make([]),
    loadEarlier: (_registry, _ref, through) => loadEarlier(through),
  });
  return { registry, state, loadEarlier, find };
};
const holding = (rows: ReadonlyArray<Row>, hasMoreHistory: boolean): EnvironmentThreadState => ({
  ...EMPTY_ENVIRONMENT_THREAD_STATE,
  status: "live",
  data: Option.some({ visibleTurnItems: rows, turnItems: rows.map(({ item }) => item) } as never),
  history: { ...EMPTY_ENVIRONMENT_THREAD_STATE.history, hasMoreHistory },
});
const NOW = Date.UTC(2026, 11, 27, 12);
beforeEach(() => {
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});
const request = (over: Partial<PlaceRequest> = {}): PlaceRequest => ({
  thread,
  ...asked,
  at: NOW,
  ...over,
});

it("waits for the thread, loads through the question once, and reports the place", async () => {
  const { registry, state, loadEarlier, find } = finder(EMPTY_ENVIRONMENT_THREAD_STATE);
  loadEarlier.mockImplementation(async () => {
    registry.set(state, holding([said("details", 9), question(10), said("later", 30)], true));
    return "loaded";
  });
  const onPlace = vi.fn();
  find(registry, request(), onPlace);
  expect(onPlace).not.toHaveBeenCalled();
  registry.set(state, holding([said("later", 30)], true));
  await vi.waitFor(() =>
    expect(onPlace).toHaveBeenCalledWith({ id: "details", text: "Text details" }),
  );
  expect(loadEarlier.mock.calls).toEqual([[`turn-item:${CARD}`]]);
  registry.set(state, holding([said("other", 9), question(10)], false));
  expect(onPlace).toHaveBeenCalledTimes(1);
});

it("stops loading at its limit, on a failure, and when nobody took it in time", async () => {
  const stuck = finder(holding([said("later", 30)], true));
  stuck.loadEarlier.mockResolvedValue("loaded");
  const onPlace = vi.fn();
  stuck.find(stuck.registry, request(), onPlace);
  await vi.waitFor(() => expect(onPlace).toHaveBeenCalledWith({ id: "later", text: "Text later" }));
  expect(stuck.loadEarlier).toHaveBeenCalledTimes(6);

  const failing = finder(holding([said("later", 30)], true));
  failing.loadEarlier.mockResolvedValue("error");
  const onFailed = vi.fn();
  failing.find(failing.registry, request(), onFailed);
  await vi.waitFor(() => expect(onFailed).toHaveBeenCalledTimes(1));
  expect(failing.loadEarlier).toHaveBeenCalledTimes(1);

  const never = finder(EMPTY_ENVIRONMENT_THREAD_STATE);
  const onLapsed = vi.fn();
  never.find(never.registry, request({ at: NOW - 60_000 }), onLapsed);
  await vi.waitFor(() => expect(onLapsed).toHaveBeenCalledWith(null));
});

it("quotes words that survive Markdown and appear once", () => {
  expect(
    placeQuote("## Two carriers\n\n**Carrier one** is cheap. See [the plan](https://x.y/z)."),
  ).toBe("Two carriers");
  expect(placeQuote("Same words here. Same words here. It's `code` then something else")).toBe(
    "then something else",
  );
  expect(placeQuote("```\nonly code here\n```")).toBe("only code here");
  expect(placeQuote("…")).toBeNull();
  // The words just before a command, so that it is in view however long the message is.
  expect(
    placeQuote(
      "Long story first.\n\nRun this on your PC:\n\n```powershell\n$b = 1\n```\n\nThen tell me.",
    ),
  ).toBe("Run this on your PC");
});

it("leads from a quote to the message itself, however it was sent, or reports that it is gone", async () => {
  const quote = (messageId: string) => quotePlace({ ...thread, messageId }, NOW);
  const placeOf = async (state: EnvironmentThreadState, messageId: string) => {
    const { registry, find, loadEarlier } = finder(state);
    loadEarlier.mockResolvedValue("noop");
    const onPlace = vi.fn();
    find(registry, quote(messageId), onPlace);
    await vi.waitFor(() => expect(onPlace).toHaveBeenCalledTimes(1));
    return { id: onPlace.mock.calls[0]![0]?.id ?? null, loads: loadEarlier.mock.calls.length };
  };
  const answer = row(20, {
    type: "user_message",
    id: "item-answer",
    messageId: `async-answer:${CARD}`,
    text: "Yes",
  });
  const rows = [said("reply", 1), sent("told", 2), answer, said("later", 30)];
  expect(await placeOf(holding(rows, true), "told")).toEqual({ id: "told", loads: 0 });
  expect(await placeOf(holding(rows, true), "reply")).toEqual({ id: "reply", loads: 0 });
  // What is on screen needs no connection.
  expect(await placeOf({ ...holding(rows, true), status: "cached" }, "told")).toMatchObject({
    id: "told",
  });
  expect(await placeOf(holding(rows, true), `turn-item:${CARD}`)).toMatchObject({
    id: `async-answer:${CARD}`,
  });
  // Never another message in its place, and no endless loading.
  expect(await placeOf(holding(rows, true), "rewound")).toEqual({ id: null, loads: 1 });
  expect(await placeOf(holding(rows, false), "rewound")).toEqual({ id: null, loads: 0 });

  const older = finder(holding([said("later", 30)], true));
  older.loadEarlier.mockImplementation(async () => {
    older.registry.set(older.state, holding(rows, true));
    return "loaded";
  });
  const onPlace = vi.fn();
  older.find(older.registry, quote("told"), onPlace);
  await vi.waitFor(() => expect(onPlace).toHaveBeenCalledWith({ id: "told", text: "told" }));
  expect(older.loadEarlier.mock.calls).toEqual([["told"]]);
});
