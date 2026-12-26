/**
 * Fork: a question card gives the conversation its room back. It folds to one line while the user
 * types a message or looks up where the question came from.
 */
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";

import { requestThreadMessageJump } from "../threadMessageJump.ts";
import { type LeadCard, leadCardPage } from "./leadThreads.ts";

export interface CardFold {
  /** The cards that were there when they folded. A new one opens them again. */
  readonly folded: ReadonlyArray<string>;
  readonly selected: string | null;
}

/** By the key of the thread whose cards they are. */
export const cardFoldAtom = Atom.family((_threadKey: string) =>
  Atom.make<CardFold>({ folded: [], selected: null }).pipe(Atom.keepAlive),
);

export const openCard = (selected: string | null): CardFold => ({ folded: [], selected });

export const foldCards = (cards: ReadonlyArray<LeadCard>, selected: string): CardFold => ({
  folded: cards.map(({ id }) => id),
  selected,
});

/** The card to show and whether it is folded. A question that came since shows first, open. */
export function foldedCardPage(cards: ReadonlyArray<LeadCard>, { folded, selected }: CardFold) {
  const fresh = folded.length === 0 ? undefined : cards.find(({ id }) => !folded.includes(id));
  const page = leadCardPage(cards, fresh?.id ?? selected);
  return page && { ...page, isFolded: folded.length > 0 && fresh === undefined };
}

/** The question's beginning as plain text, for one line. */
export const questionLine = (card: LeadCard): string =>
  (card.question?.questions[0]?.question ?? card.waitsFor ?? card.title)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:#{1,6}|[-*>]|\d+\.)\s+/gm, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();

type Rows = ReadonlyArray<Pick<OrchestrationV2ProjectedTurnItem, "item">>;

/**
 * Where a question came up: the agent's last message to the user before it, which holds the
 * details. Without one among the loaded rows, the closest message after it.
 */
export function questionPlace(rows: Rows, askedAt: number): string | null {
  let first: string | null = null;
  let place: string | null = null;
  for (const { item } of rows) {
    const id =
      item.type === "assistant_message"
        ? item.messageId
        : item.type === "dynamic_tool" && sentMessageFromToolItem(item) !== undefined
          ? item.id
          : null;
    if (id === null) continue;
    first ??= id;
    if (DateTime.toEpochMillis(item.startedAt ?? item.updatedAt) <= askedAt) place = id;
  }
  return place ?? first;
}

// A list opens a lead at a question before the lead has loaded. A request nobody took lapses.
const PENDING_MS = 30_000;
interface PlaceRequest {
  readonly threadKey: string;
  readonly askedAt: number;
  readonly at: number;
}
export const placeRequestAtom = Atom.make<PlaceRequest | null>(null).pipe(Atom.keepAlive);

export const placeRequest = (threadKey: string, card: LeadCard, now: number): PlaceRequest => ({
  threadKey,
  askedAt: card.question === null ? now : Date.parse(card.question.createdAt),
  at: now,
});

let placed: string | null = null;

/** Sends the thread's timeline to the place. False while there are no rows to look at. */
export function jumpToPlace(request: PlaceRequest, rows: Rows, now: number): boolean {
  if (now - request.at > PENDING_MS) return true;
  if (rows.length === 0) return false;
  placed = questionPlace(rows, request.askedAt);
  // The clients' jump takes the id of a tool item where a tool sent the message.
  if (placed !== null) requestThreadMessageJump(request.threadKey, placed as never);
  return true;
}

/** ThreadDetailScreen's hook: a place comes from the rows on screen, so nothing has to load for it. */
export const isPlaced = (messageId: string | null): boolean =>
  messageId !== null && messageId === placed;
