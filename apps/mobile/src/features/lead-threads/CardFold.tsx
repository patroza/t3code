import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  cardFoldAtom,
  foldCards,
  foldedCardPage,
  jumpToPlace,
  openCard,
  placeRequest,
  placeRequestAtom,
  questionLine,
} from "@t3tools/client-runtime/state/lead-card-fold";
import type { LeadCard, NeedsYouEntry } from "@t3tools/client-runtime/state/lead-threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react-native";
import { useEffect, useRef } from "react";
import { Keyboard, Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { leadThreads, useLeadTurnItems } from "../../state/leadThreads";
import { useTimelineVisibleTurnItems } from "../../state/use-thread-detail";
import { composerDraftsLoadedAtom, useComposerDraft } from "../../state/use-composer-drafts";
import { useOpenLinkedThread } from "../threads/useOpenLinkedThread";

const keyOf = (ref: ScopedThreadRef) => scopedThreadKey(ref.environmentId, ref.threadId);

/** Which of a thread's cards shows, and whether it is folded to a line. */
export function useCardFold(threadRef: ScopedThreadRef) {
  const key = keyOf(threadRef);
  const cards = useAtomValue(leadThreads.cardsAtom(threadRef));
  const [state, setState] = useAtom(cardFoldAtom(key));
  const page = foldedCardPage(cards, state);
  const fold = () => {
    if (page !== null && !page.isFolded) setState(foldCards(cards, page.card.id));
  };
  return {
    page,
    fold,
    select: (id: string | null) => setState(openCard(id)),
    showPlace: () => {
      if (page === null) return;
      Keyboard.dismiss();
      fold();
      appAtomRegistry.set(placeRequestAtom, placeRequest(key, page.card, Date.now()));
    },
  };
}

/** From the list of everything that waits: opens the lead where the question came up. */
export function useShowEntryPlace({ lead, card }: NeedsYouEntry) {
  const openThread = useOpenLinkedThread();
  return () => {
    const ref = lead?.ref ?? card.thread;
    const cards = appAtomRegistry.get(leadThreads.cardsAtom(ref));
    appAtomRegistry.set(
      cardFoldAtom(keyOf(ref)),
      foldCards(cards.length === 0 ? [card] : cards, card.id),
    );
    appAtomRegistry.set(placeRequestAtom, placeRequest(keyOf(ref), card, Date.now()));
    openThread(ref);
  };
}

export function ShowPlaceButton(props: { readonly onPress: () => void }) {
  const gt = useGT();
  return (
    <Pressable
      accessibilityRole="button"
      className="min-h-11 max-w-28 shrink-0 justify-center pl-2 active:opacity-70"
      onPress={props.onPress}
    >
      <Text className="text-right text-xs text-primary-text">{gt`Show in conversation`}</Text>
    </Pressable>
  );
}

/** What is left of the card: that something waits, and how the question starts. */
export function FoldedCard(props: {
  readonly card: LeadCard;
  readonly count: number;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const line = questionLine(props.card);
  return (
    <Pressable
      testID="folded-card"
      accessibilityRole="button"
      accessibilityState={{ expanded: false }}
      accessibilityLabel={gt`Open the question: ${{ line }}`}
      className="min-h-11 flex-row items-center gap-2 px-4 active:opacity-70"
      onPress={props.onOpen}
    >
      <SymbolView
        name="questionmark.circle.fill"
        size={15}
        tintColorClassName="accent-warning-foreground"
      />
      <Text className="min-w-0 flex-1 text-sm" numberOfLines={1}>
        {line}
      </Text>
      {props.count > 1 ? (
        <Text className="text-xs text-foreground-muted">{props.count}</Text>
      ) : null}
      <SymbolView name="chevron.up" size={11} tintColorClassName="accent-foreground-muted" />
    </Pressable>
  );
}

function DraftWatch(props: { readonly draftKey: string; readonly onType: () => void }) {
  const { text } = useComposerDraft(props.draftKey);
  const { onType } = props;
  const previous = useRef(text);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native composer writes the draft; typing there is what folds the card
  useEffect(() => {
    if (previous.current === text) return;
    previous.current = text;
    if (text.trim() !== "") onType();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- only a changed draft is typing
  }, [text]);
  return null;
}

/** Calls back when the user writes a message to this thread, not when a saved draft loads. */
export function OnTyping(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onType: () => void;
}) {
  const loaded = useAtomValue(composerDraftsLoadedAtom);
  return loaded ? <DraftWatch draftKey={keyOf(props.threadRef)} onType={props.onType} /> : null;
}

function PlaceSearch({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const request = useAtomValue(placeRequestAtom);
  const rows = useLeadTurnItems(threadRef, useTimelineVisibleTurnItems(threadRef));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the native timeline once the thread's rows have arrived
  useEffect(() => {
    if (request !== null && jumpToPlace(request, rows, Date.now())) {
      appAtomRegistry.set(placeRequestAtom, null);
    }
  }, [request, rows]);
  return null;
}

/** Reads the timeline only while a place is asked for. */
export function PlaceJump({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const asked = useAtomValue(placeRequestAtom)?.threadKey === keyOf(threadRef);
  return asked ? <PlaceSearch threadRef={threadRef} /> : null;
}
