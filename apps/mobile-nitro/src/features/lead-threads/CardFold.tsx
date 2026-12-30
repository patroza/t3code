import { useAtom, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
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
  PLACE_MARK_MS,
  PLACE_NOTICE_MS,
  type PlaceRequest,
  placeMarkAtom,
  placeRequestAtom,
  quoteMissingAtom,
} from "@t3tools/client-runtime/state/question-place";
import { threadFeedEntryMatchesSource } from "@t3tools/client-runtime/work-log/thread-feed";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { Keyboard, Text, View } from "nitro-ui-renderer";
import { type ReactNode, useEffect, useRef } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { cardAnswers } from "../../state/cardAnswers.ts";
import { composerDraftsAtom, composerDraftsReadyAtom } from "../../state/composerDrafts.ts";
import { findQuestionPlace, leadThreads } from "../../state/leadThreads.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { colorWithAlpha, useTheme } from "../../ui/theme.ts";
import { dismissKeyboard } from "../../ui/uikit.ts";

/** The thread that asks opens at the question, with the card open. */
export function askPlace(card: LeadCard) {
  appAtomRegistry.set(cardFoldAtom(scopedThreadKey(card.thread)), openCard(card.id));
  appAtomRegistry.set(placeRequestAtom, cardPlace(card, Date.now()));
}

/** Which of a thread's cards shows, and whether it is folded to a line. */
export function useCardFold(threadRef: ScopedThreadRef) {
  const key = scopedThreadKey(threadRef);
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
      void Keyboard.dismiss();
      fold();
      appAtomRegistry.set(placeRequestAtom, cardPlace(page.card, Date.now()));
    },
  };
}

/** From the list of everything that waits: the thread that asks, where it asked, with the card open. */
export function useOpenQuestion(
  entry: NeedsYouEntry,
  openThread: (thread: ScopedThreadRef, title: string) => void,
) {
  return () => {
    const { card } = entry;
    appAtomRegistry.set(cardFoldAtom(scopedThreadKey(card.thread)), openCard(card.id));
    appAtomRegistry.set(placeRequestAtom, entryPlace(entry, Date.now()));
    openThread(card.thread, card.title);
  };
}

/** To where the message box can answer it. Sending or leaving there comes back to the list. */
export function answerManually(
  entry: NeedsYouEntry,
  questionId: string,
  openThread: (thread: ScopedThreadRef, title: string) => void,
  openQuestion: () => void,
): void {
  const { lead, card } = entry;
  const request = card.question;
  if (request === null) return;
  const { thread } = card;
  const { requestId } = request;
  const refused = appAtomRegistry.get(cardRefusalAtom(requestId)) !== null;
  const leadAsks = lead !== null && appAtomRegistry.get(leadThreads.composerAsksAtom(lead.ref));
  const box = answerBoxOf({ thread, lead: lead?.ref ?? null, leadAsks, requestId, refused });
  if (box !== null) cardAnswers.openBox(box, { thread, request, questionId, fromList: true });
  if (box === null || lead === null || scopedThreadKey(box) === scopedThreadKey(thread)) {
    openQuestion();
  } else {
    openThread(box, lead.title);
  }
  if (box === null) return;
  // The keyboard takes the card's room. The line above the box says which question it is.
  const cards = appAtomRegistry.get(leadThreads.cardsAtom(box));
  appAtomRegistry.set(cardFoldAtom(scopedThreadKey(box)), foldCards(cards, card.id));
}

/** A card's heading, the way to where its question came up. */
export function PlaceHeading(props: {
  /** Of the thread that asks. A card inside its own thread has none. */
  readonly title: string;
  readonly text: string;
  readonly machine?: string | null;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <Pressable
      accessibilityTitle={[m(msg("Show in conversation")), props.title || props.text].join(": ")}
      onPress={props.onPress}
      layout={{ flex: 1, minHeight: 44, justifyContent: "center", paddingRight: 12 }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Text
          fontSize={13}
          fontWeight="bold"
          color={theme.foreground}
          numberOfLines={1}
          layout={{ flexShrink: 1 }}
        >
          {props.text}
        </Text>
        <Icon name="arrow.up.right" size={12} color={theme.iconMuted} />
      </View>
      {props.machine == null ? null : (
        <Text fontSize={12} color={theme.muted} numberOfLines={1}>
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
  const theme = useTheme();
  const m = useMessages();
  const line = questionLine(props.card);
  return (
    <Pressable
      accessibilityTitle={m(msg`Open the question: ${{ line }}`)}
      onPress={() => {
        // On a small phone the keyboard leaves no room for the question and its options.
        dismissKeyboard();
        props.onOpen();
      }}
      layout={{
        minHeight: 44,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 14,
        paddingRight: 14,
        borderWidth: 1,
      }}
      style={{ background: theme.cardAlt, cornerRadius: 20, borderColor: theme.border }}
    >
      <Icon name="questionmark.circle.fill" size={15} color={theme.warningForeground} />
      <Text fontSize={14} color={theme.foreground} numberOfLines={1} layout={{ flex: 1 }}>
        {line}
      </Text>
      {props.count > 1 ? (
        <Text fontSize={12} color={theme.muted}>
          {String(props.count)}
        </Text>
      ) : null}
      <Icon name="chevron.up" size={11} color={theme.iconMuted} />
    </Pressable>
  );
}

function DraftWatch(props: { readonly draftKey: string; readonly onType: () => void }) {
  const text = useAtomValue(composerDraftsAtom, (drafts) => drafts[props.draftKey]?.text ?? "");
  const { onType } = props;
  const previous = useRef(text);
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
  const ready = useAtomValue(composerDraftsReadyAtom);
  return ready ? (
    <DraftWatch draftKey={scopedThreadKey(props.threadRef)} onType={props.onType} />
  ) : null;
}

// Not a native toast: that one attaches to the quote's sheet and closes along with it.
function QuoteMissing() {
  const theme = useTheme();
  const m = useMessages();
  useEffect(() => {
    const timer = setTimeout(() => appAtomRegistry.set(quoteMissingAtom, null), PLACE_NOTICE_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        marginLeft: 12,
        marginRight: 12,
        marginBottom: 8,
        padding: 12,
      }}
      style={{ background: theme.groupedCard, cornerRadius: 16 }}
    >
      <Icon name="exclamationmark.triangle" size={16} color={theme.icon} />
      <Text fontSize={14} fontWeight="medium" color={theme.foreground} layout={{ flex: 1 }}>
        {m(msg("Couldn't find this message in the conversation"))}
      </Text>
    </View>
  );
}

function PlaceSearch({ request }: { readonly request: PlaceRequest }) {
  useEffect(
    () =>
      findQuestionPlace(appAtomRegistry, request, (place) => {
        appAtomRegistry.set(placeRequestAtom, null);
        if (place !== null) jumpToPlace(appAtomRegistry, request.thread, place);
        else if (request.messageId !== undefined) {
          appAtomRegistry.set(quoteMissingAtom, scopedThreadKey(request.thread));
        }
      }),
    [request],
  );
  return null;
}

/** Reads the timeline only while a place is asked for. */
export function PlaceJump({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const request = useAtomValue(placeRequestAtom);
  const isMissing = useAtomValue(quoteMissingAtom) === scopedThreadKey(threadRef);
  if (request !== null && scopedThreadKey(request.thread) === scopedThreadKey(threadRef)) {
    return <PlaceSearch request={request} />;
  }
  return isMissing ? <QuoteMissing /> : null;
}

function Marked({ children }: { readonly children: ReactNode }) {
  const theme = useTheme();
  useEffect(() => {
    const timer = setTimeout(() => appAtomRegistry.set(placeMarkAtom, null), PLACE_MARK_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <View style={{ background: colorWithAlpha(theme.primary, 0.1), cornerRadius: 12 }}>
      {children}
    </View>
  );
}

/** The timeline's hook around every row: tints the message a question's place was found at, briefly. */
export function PlaceMark(props: {
  readonly entry: Parameters<typeof threadFeedEntryMatchesSource>[0];
  readonly children: ReactNode;
}) {
  const marked = useAtomValue(
    placeMarkAtom,
    (id) => id !== null && threadFeedEntryMatchesSource(props.entry, id),
  );
  return marked ? <Marked>{props.children}</Marked> : props.children;
}
