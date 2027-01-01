import { useAtom, useAtomValue } from "@effect/atom-react";
import { answerBoxOf } from "@t3tools/client-runtime/state/card-answer-box";
import { cardRefusalAtom } from "@t3tools/client-runtime/state/card-answers";
import {
  cardFoldAtom,
  foldCards,
  foldedCardPage,
  openCard,
  questionLine,
} from "@t3tools/client-runtime/state/lead-card-fold";
import type { LeadCard, NeedsYouEntry } from "@t3tools/client-runtime/state/lead-threads";
import {
  cardPlace,
  entryPlace,
  jumpToPlace,
  PLACE_NOTICE_MS,
  type PlaceRequest,
  placeRequestAtom,
  quoteMissingAtom,
} from "@t3tools/client-runtime/state/question-place";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react-native";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useEffect, useRef } from "react";
import { Pressable, View } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Toast } from "../../components/ui/Toast";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { cardAnswers } from "../../state/cardAnswers";
import { findQuestionPlace, leadThreads } from "../../state/leadThreads";
import { composerDraftsLoadedAtom, useComposerDraft } from "../../state/use-composer-drafts";

const keyOf = (ref: ScopedThreadRef) => scopedThreadKey(ref.environmentId, ref.threadId);

/** React Native's own `Keyboard.dismiss` does not reach the composer, a native editor of ours. */
const hideKeyboard = () => void KeyboardController.dismiss();

/** The thread that asks opens at the question, with the card open. */
export function askPlace(card: LeadCard) {
  appAtomRegistry.set(cardFoldAtom(keyOf(card.thread)), openCard(card.id));
  appAtomRegistry.set(placeRequestAtom, cardPlace(card, Date.now()));
}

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
      hideKeyboard();
      fold();
      appAtomRegistry.set(placeRequestAtom, cardPlace(page.card, Date.now()));
    },
  };
}

/** What the list of everything that waits opens. Always on top of it, so that Back returns there. */
export function useOpenFromList() {
  const navigation = useNavigation();
  const openThread = ({ environmentId, threadId }: ScopedThreadRef) =>
    navigation.dispatch(StackActions.push("Thread", { environmentId, threadId }));
  /** The thread that asks, where it asked, with the card open. */
  const openQuestion = (entry: NeedsYouEntry) => {
    const { card } = entry;
    appAtomRegistry.set(cardFoldAtom(keyOf(card.thread)), openCard(card.id));
    appAtomRegistry.set(placeRequestAtom, entryPlace(entry, Date.now()));
    openThread(card.thread);
  };
  return {
    openThread,
    openQuestion,
    /** To where the message box can answer it. Sending or leaving there comes back to the list. */
    answerManually: (entry: NeedsYouEntry, questionId: string) => {
      const { lead, card } = entry;
      const request = card.question;
      if (request === null) return;
      const { thread } = card;
      const { requestId } = request;
      const refused = appAtomRegistry.get(cardRefusalAtom(requestId)) !== null;
      const leadAsks = lead !== null && appAtomRegistry.get(leadThreads.composerAsksAtom(lead.ref));
      const box = answerBoxOf({ thread, lead: lead?.ref ?? null, leadAsks, requestId, refused });
      if (box !== null) cardAnswers.openBox(box, { thread, request, questionId, fromList: true });
      if (box === null || keyOf(box) === keyOf(thread)) openQuestion(entry);
      else openThread(box);
      if (box === null) return;
      // The keyboard takes the card's room. The line above the box says which question it is.
      const cards = appAtomRegistry.get(leadThreads.cardsAtom(box));
      appAtomRegistry.set(cardFoldAtom(keyOf(box)), foldCards(cards, card.id));
    },
  };
}

/** A card's heading, the way to where its question came up. */
export function PlaceHeading(props: {
  /** Of the thread that asks. A card inside its own thread has none. */
  readonly title: string;
  readonly text: string;
  readonly machine?: string | null;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  return (
    <Pressable
      testID="show-place"
      accessibilityRole="button"
      accessibilityLabel={[gt`Show in conversation`, props.title || props.text].join(": ")}
      className="min-h-11 min-w-0 flex-1 justify-center pr-3 active:opacity-70"
      onPress={props.onPress}
    >
      <View className="flex-row items-center gap-1.5">
        <Text className="min-w-0 shrink font-t3-bold text-sm" numberOfLines={1}>
          {props.text}
        </Text>
        <SymbolView name="arrow.up.right" size={12} tintColorClassName="accent-foreground-muted" />
      </View>
      {props.machine == null ? null : (
        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
          {props.machine}
        </Text>
      )}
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
      onPress={() => {
        // On a small phone the keyboard leaves no room for the question and its options.
        hideKeyboard();
        props.onOpen();
      }}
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

function PlaceSearch({ request }: { readonly request: PlaceRequest }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the thread's history up to the question, then scrolls the native timeline there
  useEffect(
    () =>
      findQuestionPlace(appAtomRegistry, request, (place) => {
        appAtomRegistry.set(placeRequestAtom, null);
        if (place !== null) jumpToPlace(appAtomRegistry, request.thread, place);
        else if (request.messageId !== undefined) {
          appAtomRegistry.set(quoteMissingAtom, keyOf(request.thread));
        }
      }),
    [request],
  );
  return null;
}

function QuoteMissing() {
  const gt = useGT();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- takes the notice away again after a moment
  useEffect(() => {
    const clear = () => appAtomRegistry.set(quoteMissingAtom, null);
    const timer = setTimeout(clear, PLACE_NOTICE_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <View testID="quote-missing" pointerEvents="none" className="mx-4 mb-2">
      <Toast tone="warning" message={gt`Couldn't find this message in the conversation`} />
    </View>
  );
}

/** Reads the timeline only while a place is asked for. */
export function PlaceJump({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const request = useAtomValue(placeRequestAtom);
  const isMissing = useAtomValue(quoteMissingAtom) === keyOf(threadRef);
  if (request !== null && keyOf(request.thread) === keyOf(threadRef)) {
    return <PlaceSearch request={request} />;
  }
  return isMissing ? <QuoteMissing /> : null;
}
