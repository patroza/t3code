/**
 * Fork: a question card gives the conversation its room back. It folds to one line while the user
 * types a message or looks up where the question came from.
 */
import * as Atom from "effect/reactivity/Atom";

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
