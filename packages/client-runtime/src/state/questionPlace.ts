// oxlint-disable effecttsgo/global-date -- called from a client's handlers and effects, outside an Effect runtime
/**
 * Fork: opens a thread where one of its questions came up. The thread asked for looks the place up
 * itself, loading earlier history only as far as the question, so every other visit costs nothing.
 */
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import { isUserCardId } from "@t3tools/shared/userCards";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { scopedThreadKey } from "../environment/scoped.ts";
import { requestThreadMessageJump } from "../threadMessageJump.ts";
import { type LeadCard, leadTurnItems } from "./leadThreads.ts";
import type { NeedsYouEntry } from "./needsYou.ts";
import { openCardText } from "./openCardRow.ts";
import type { ThreadHistoryLoadEarlierResult } from "./threadHistoryController.ts";
import type { ChildThreadApproval } from "./threadRequests.ts";
import type { EnvironmentThreadState } from "./threadState.ts";

export interface PlaceRequest {
  readonly thread: ScopedThreadRef;
  /** The question or approval itself. Null for a wait. */
  readonly requestId: string | null;
  /** In epoch milliseconds. Null when an older server does not say, which means its latest. */
  readonly askedAt: number | null;
  readonly at: number;
}

/**
 * What to show: an open card's own row, as an agent with many topics often wrote about another one
 * last. Any other question has its panel in the thread, so its place is the message before it.
 */
export interface QuestionPlace {
  /** A message's id, or the id of the tool item that sent it. */
  readonly id: string;
  readonly text: string;
}

export const placeRequestAtom = Atom.make<PlaceRequest | null>(null).pipe(Atom.keepAlive);

/** From the list of everything that waits: the thread that asked, at its question. */
export const entryPlace = (
  { card, approval, since }: NeedsYouEntry,
  now: number,
): PlaceRequest => ({
  thread: card.thread,
  requestId: (card.question ?? approval)?.requestId ?? null,
  askedAt: since === null ? null : Date.parse(since),
  at: now,
});

/** From a card inside a lead or the thread itself. */
export const cardPlace = ({ thread, question }: LeadCard, now: number): PlaceRequest => ({
  thread,
  requestId: question?.requestId ?? null,
  askedAt: question === null ? null : Date.parse(question.createdAt),
  at: now,
});

/** From an approval that shows inside a lead. */
export const approvalPlace = (
  { thread, approval }: ChildThreadApproval,
  now: number,
): PlaceRequest => ({
  thread,
  requestId: approval.requestId,
  askedAt: Date.parse(approval.createdAt),
  at: now,
});

type Row = Pick<OrchestrationV2ProjectedTurnItem, "item">;

function agentMessage({ item }: Row): QuestionPlace | null {
  if (item.type === "assistant_message") {
    return item.text.trim() === "" ? null : { id: item.messageId, text: item.text };
  }
  const sent = item.type === "dynamic_tool" ? sentMessageFromToolItem(item) : undefined;
  return sent === undefined ? null : { id: item.id, text: sent };
}

const askedBy = (requestId: string) => (row: Row) =>
  "requestId" in row.item && row.item.requestId === requestId;

const startedAt = ({ item }: Row) => DateTime.toEpochMillis(item.startedAt ?? item.updatedAt);

export interface PlaceSource {
  /** What the thread shows: for a lead, without its own work. */
  readonly rows: ReadonlyArray<Row>;
  readonly hidesWork: boolean;
  /** Everything loaded, with a pending question's item however far back it is. */
  readonly items: ReadonlyArray<Row["item"]>;
  /** Older rows, a gap an earlier jump left, or folded turns could hold it. */
  readonly hasUnloaded: boolean;
  readonly hasGaps: boolean;
}

export type PlaceStep =
  | { readonly _tag: "show"; readonly place: QuestionPlace | null }
  /** Through an entry, or without one the next older page. */
  | { readonly _tag: "load"; readonly throughEntryId?: string };

/** The next step towards a question's place. `canLoad` is false once loading brings no more. */
export function questionPlaceStep(
  request: Pick<PlaceRequest, "requestId" | "askedAt">,
  source: PlaceSource,
  canLoad: boolean,
): PlaceStep {
  const { rows, hidesWork, items, hasGaps } = source;
  const { requestId } = request;
  const askedAt = request.askedAt ?? Number.POSITIVE_INFINITY;
  const asked = requestId === null ? -1 : rows.findIndex(askedBy(requestId));
  const before =
    asked === -1 ? rows.filter((row) => startedAt(row) <= askedAt) : rows.slice(0, asked);
  const last = before.findLast((row) => agentMessage(row) !== null);
  const place = last === undefined ? null : agentMessage(last);
  // What a lead sent is all here without its work, so time alone finds the one before. A plain
  // reply is not sure: it leaves the lead's view once a question of the same turn is loaded.
  const isSent = hidesWork && last?.item.type !== "assistant_message";
  const isOpenCard =
    requestId !== null &&
    items.some((item) => askedBy(requestId)({ item }) && openCardText(item) !== null);
  const card = rows[asked]?.item;
  const own = card === undefined ? null : openCardText(card);
  const isSure = asked !== -1 || (!isOpenCard && !hasGaps && (requestId === null || isSent));
  if ((place !== null && isSure) || !canLoad || !source.hasUnloaded) {
    return {
      _tag: "show",
      place:
        card !== undefined && own !== null
          ? { id: card.id, text: own }
          : (place ?? rows.map(agentMessage).find((message) => message !== null) ?? null),
    };
  }
  if (requestId === null || asked !== -1) return { _tag: "load" };
  const entry =
    items.find((item) => askedBy(requestId)({ item }))?.id ??
    // Answered meanwhile, so nothing keeps it loaded. AskUserTool names a card's item so.
    (isUserCardId(requestId) ? `turn-item:${requestId}` : null);
  return entry === null ? { _tag: "load" } : { _tag: "load", throughEntryId: entry };
}

// A request nobody took lapses, so a later plain visit does not jump.
const PENDING_MS = 30_000;
const MAX_LOADS = 6;

type LeadRowsView = "all" | "idle" | "working";

export function createPlaceFinder(input: {
  readonly stateAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadState>;
  readonly viewAtom: (ref: ScopedThreadRef) => Atom.Atom<LeadRowsView>;
  readonly sinceAtom: (ref: ScopedThreadRef) => Atom.Atom<number | null>;
  readonly earlierMessagesAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlyArray<OrchestrationV2ProjectedTurnItem>>;
  readonly loadEarlier: (
    registry: AtomRegistry.AtomRegistry,
    ref: ScopedThreadRef,
    throughEntryId: string | undefined,
  ) => Promise<ThreadHistoryLoadEarlierResult["_tag"]>;
}) {
  const sourceAtom = (ref: ScopedThreadRef) =>
    Atom.make((get): PlaceSource | null => {
      const { data, status, history } = get(input.stateAtom(ref));
      if (Option.isNone(data) || status !== "live" || history.loading) return null;
      const { visibleTurnItems, turnItems } = data.value;
      const view = get(input.viewAtom(ref));
      const hasGaps = (history.gaps?.length ?? 0) > 0;
      return {
        rows:
          view === "all"
            ? visibleTurnItems
            : leadTurnItems([...get(input.earlierMessagesAtom(ref)), ...visibleTurnItems], {
                isWorking: view === "working",
                leadSince: get(input.sinceAtom(ref)),
              }),
        hidesWork: view !== "all",
        items: turnItems,
        hasGaps,
        hasUnloaded:
          history.hasMoreHistory ||
          hasGaps ||
          visibleTurnItems.some(({ item }) => item.deferredWork?.deferredTurn === true),
      };
    });

  /** Calls back once, with null when the thread holds no message to show. Returns how to stop. */
  return (
    registry: AtomRegistry.AtomRegistry,
    request: PlaceRequest,
    onPlace: (place: QuestionPlace | null) => void,
  ): (() => void) => {
    const atom = sourceAtom(request.thread);
    let loads = 0;
    let isLoading = false;
    let isDone = false;
    const stop = () => {
      if (isDone) return;
      isDone = true;
      clearTimeout(lapse);
      unsubscribe();
    };
    const step = async () => {
      if (isDone || isLoading) return;
      const source = registry.get(atom);
      if (source === null) return;
      const next = questionPlaceStep(request, source, loads < MAX_LOADS);
      if (next._tag === "show") {
        stop();
        onPlace(next.place);
        return;
      }
      loads += 1;
      isLoading = true;
      const result = await input.loadEarlier(registry, request.thread, next.throughEntryId);
      isLoading = false;
      if (result === "error" || result === "noop") loads = MAX_LOADS;
      void step();
    };
    const unsubscribe = registry.subscribe(atom, () => void step());
    // oxlint-disable-next-line effecttsgo/global-timers -- called from a client's effect, which also stops it
    const lapse = setTimeout(
      () => {
        stop();
        onPlace(null);
      },
      Math.max(0, request.at + PENDING_MS - Date.now()),
    );
    void step();
    return stop;
  };
}

let placed: string | null = null;

/** The feed row to mark for a moment, by the id of its message. */
export const placeMarkAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive);
export const PLACE_MARK_MS = 2_500;

/** Sends a mobile feed to the place. */
export function jumpToPlace(
  registry: AtomRegistry.AtomRegistry,
  thread: ScopedThreadRef,
  place: QuestionPlace,
): void {
  placed = place.id;
  registry.set(placeMarkAtom, place.id);
  // The clients' jump takes the id of a tool item where a tool sent the message.
  requestThreadMessageJump(scopedThreadKey(thread), place.id as never);
}

/** ThreadDetailScreen's hook: a place comes from the rows on screen, so nothing has to load for it. */
export const isPlaced = (messageId: string | null): boolean =>
  messageId !== null && messageId === placed;

const FENCED = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[^\n]*$|(?![\s\S]))/m;
const FENCED_ALL = new RegExp(FENCED, "gm");

/**
 * Words of a message that read the same once its Markdown is drawn, and appear only once in it:
 * the web finds and marks a message by a quote from it. With a code block in the message, the last
 * such words before it, so that a command for the user comes into view.
 */
export function placeQuote(text: string): string | null {
  const runsOf = (part: string) =>
    (part.replace(/\]\([^)]*\)/g, "]\n").match(/[\p{L}\p{N}]+(?: [\p{L}\p{N}]+)*/gu) ?? []).filter(
      (run) => text.indexOf(run) === text.lastIndexOf(run),
    );
  const code = FENCED.exec(text);
  const before = code === null ? [] : runsOf(text.slice(0, code.index));
  const nearest = before.findLast((run) => run.length >= 12);
  if (nearest !== undefined) return nearest;
  const prose = runsOf(text.replace(FENCED_ALL, "\n"));
  const runs = prose.length > 0 ? prose : runsOf(text);
  return (
    runs.find((run) => run.length >= 12) ??
    [...runs].sort((left, right) => right.length - left.length)[0] ??
    null
  );
}
