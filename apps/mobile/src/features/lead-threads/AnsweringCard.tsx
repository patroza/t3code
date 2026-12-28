/** Fork: the message box as the answer field of a question card, see client-runtime's cardAnswerBox.ts. */
import { useAtomValue } from "@effect/atom-react";
import {
  boxQuestionLine,
  cardAnswerBoxAtom,
  isCardAnswerRunId,
} from "@t3tools/client-runtime/state/card-answer-box";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react-native";
import { type RefObject, useEffect } from "react";
import { Pressable, View } from "react-native";

import type { ComposerEditorHandle } from "../../components/ComposerEditor";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cardAnswers } from "../../state/cardAnswers";

/** Right above the message box: which question it answers, and the way back to a message. */
export function AnsweringCard(props: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const { environmentId, threadId } = props.threadRef;
  const box = useAtomValue(cardAnswerBoxAtom(props.threadRef));
  const isClosed = useAtomValue(cardAnswers.isBoxClosedAtom(props.threadRef));
  const picked = useAtomValue(cardAnswers.boxPicksAtom(props.threadRef));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends an answer opened from the list when its screen is left
  useEffect(
    () => (box === null ? undefined : cardAnswers.presentBox({ environmentId, threadId })),
    [box, environmentId, threadId],
  );
  if (box === null) return null;
  return (
    <View
      testID="answering-card"
      className="mx-4 mb-2 min-h-11 flex-row items-center gap-2 rounded-2xl border border-border bg-card pl-3"
    >
      <SymbolView name="pencil" size={12} tintColorClassName="accent-warning-foreground" />
      <Text
        className="min-w-0 flex-1 py-1.5 text-xs"
        numberOfLines={isClosed ? 3 : picked === "" ? 1 : 2}
      >
        {isClosed ? (
          <T>This question is closed. Your answer was not sent. ✕ makes it a message.</T>
        ) : picked === "" ? (
          gt`Answering: ${{ question: boxQuestionLine(box) }}`
        ) : (
          gt`Answering with “${{ option: picked }}”: ${{ question: boxQuestionLine(box) }}`
        )}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Back to a normal message`}
        className="size-11 items-center justify-center active:opacity-70"
        onPress={() => cardAnswers.leaveBox(props.threadRef)}
      >
        <SymbolView name="xmark" size={12} tintColorClassName="accent-foreground-muted" />
      </Pressable>
    </View>
  );
}

/** ThreadComposer's hook: the box takes the focus when it starts to answer, and says so. */
export function useAnsweringComposer<
  Presentation extends { readonly label: string; readonly icon: string },
>(
  runId: string | null,
  editorRef: RefObject<ComposerEditorHandle | null>,
  presentation: Presentation,
): { readonly presentation: Presentation; readonly placeholder: string | null } {
  const gt = useGT();
  const answering = runId !== null && isCardAnswerRunId(runId) ? runId : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the native editor once the answer's draft is in it
  useEffect(() => {
    if (answering === null) return;
    const timer = setTimeout(() => editorRef.current?.focus(), 250);
    return () => clearTimeout(timer);
  }, [answering, editorRef]);
  return answering !== null
    ? {
        presentation: { ...presentation, label: gt`Send answer` },
        placeholder: gt`Type your answer`,
      }
    : { presentation, placeholder: null };
}
