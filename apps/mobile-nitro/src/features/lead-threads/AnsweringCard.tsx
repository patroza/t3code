/** Fork: the message box as the answer field of a question card, see client-runtime's cardAnswerBox.ts. */
import { useAtomValue } from "@effect/atom-react";
import {
  boxQuestionLine,
  cardAnswerBoxAtom,
  isCardAnswerRunId,
} from "@t3tools/client-runtime/state/card-answer-box";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { type RefObject, useEffect } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { cardAnswers } from "../../state/cardAnswers.ts";
import type { ComposerEditorHandle } from "../../ui/ComposerEditor.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

/** Right above the message box: which question it answers, and the way back to a message. */
export function AnsweringCard(props: { readonly threadRef: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  const { environmentId, threadId } = props.threadRef;
  const box = useAtomValue(cardAnswerBoxAtom(props.threadRef));
  const isClosed = useAtomValue(cardAnswers.isBoxClosedAtom(props.threadRef));
  const picked = useAtomValue(cardAnswers.boxPicksAtom(props.threadRef));
  useEffect(
    () => (box === null ? undefined : cardAnswers.presentBox({ environmentId, threadId })),
    [box, environmentId, threadId],
  );
  if (box === null) return null;
  return (
    <View
      layout={{
        minHeight: 44,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 12,
        borderWidth: 1,
      }}
      style={{ background: theme.cardAlt, cornerRadius: 16, borderColor: theme.border }}
    >
      <Icon name="pencil" size={12} color={theme.warningForeground} />
      <Text
        fontSize={12}
        color={theme.foreground}
        numberOfLines={isClosed ? 3 : picked === "" ? 1 : 2}
        layout={{ flex: 1 }}
      >
        {isClosed
          ? m(msg("This question is closed. Your answer was not sent. ✕ makes it a message."))
          : picked === ""
            ? m(msg`Answering: ${{ question: boxQuestionLine(box) }}`)
            : m(msg`Answering with “${{ option: picked }}”: ${{ question: boxQuestionLine(box) }}`)}
      </Text>
      <Pressable
        accessibilityTitle={m(msg("Back to a normal message"))}
        onPress={() => cardAnswers.leaveBox(props.threadRef)}
        layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
      >
        <Icon name="xmark" size={12} color={theme.muted} />
      </Pressable>
    </View>
  );
}

/** Composer's hook: the box takes the focus when it starts to answer, and says so. */
export function useAnsweringComposer<
  Presentation extends { readonly label: string; readonly icon: string },
>(
  runId: string | null,
  editor: RefObject<ComposerEditorHandle | null>,
  presentation: Presentation,
): { readonly presentation: Presentation; readonly placeholder: string | null } {
  const m = useMessages();
  const answering = runId !== null && isCardAnswerRunId(runId) ? runId : null;
  useEffect(() => {
    if (answering === null) return;
    const timer = setTimeout(() => editor.current?.focus(), 250);
    return () => clearTimeout(timer);
  }, [answering, editor]);
  return answering === null
    ? { presentation, placeholder: null }
    : {
        presentation: { ...presentation, label: m(msg("Send answer")) },
        placeholder: m(msg("Type your answer")),
      };
}
