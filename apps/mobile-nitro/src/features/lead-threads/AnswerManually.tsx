/** Fork: a card's way to the message box, and what is already written there for the question. */
import { useAtomValue } from "@effect/atom-react";
import {
  answerImagesLabel,
  boxAnswering,
  cardAnswerBoxesAtom,
  takesTypedAnswer,
} from "@t3tools/client-runtime/state/card-answer-box";
import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import type { ThreadUserInputQuestion } from "@t3tools/client-runtime/state/thread-requests";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";

export function AnswerManually(props: {
  readonly question: ThreadUserInputQuestion;
  readonly requestId: string;
  readonly draft: PendingUserInputDraftAnswer | undefined;
  readonly disabled: boolean;
  readonly onPress: (questionId: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { question, draft } = props;
  const inBox = useAtomValue(
    cardAnswerBoxesAtom,
    (boxes) => boxAnswering(boxes, props.requestId)?.questionId === question.id,
  );
  if (!takesTypedAnswer(question)) return null;
  const images = draft?.attachmentCount ?? 0;
  const written = [draft?.customAnswer?.trim(), images === 0 ? "" : m(answerImagesLabel(images))]
    .filter(Boolean)
    .join(" · ");
  return (
    <View layout={{ gap: 6 }}>
      <Button
        label={m(msg("Answer manually"))}
        icon="pencil"
        disabled={props.disabled || inBox}
        fullWidth
        onPress={() => props.onPress(question.id)}
      />
      {written === "" ? null : (
        <Text fontSize={13} color={theme.muted} numberOfLines={2}>
          {written}
        </Text>
      )}
    </View>
  );
}
