/** Fork: answers that this device could not deliver yet, why, and what the user can do. */
import { useAtomValue } from "@effect/atom-react";
import type { CardAnswer } from "@t3tools/client-runtime/state/card-answer-state";
import { cardAnswerText } from "@t3tools/client-runtime/state/card-answers";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { cardAnswers } from "../../state/cardAnswers.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";

export function LateAnswer(props: { readonly answer: CardAnswer }) {
  const theme = useTheme();
  const m = useMessages();
  const { answer } = props;
  const late = useAtomValue(cardAnswers.lateAtom(answer));
  return (
    <View
      layout={{
        minHeight: 44,
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        paddingLeft: 12,
        paddingRight: 12,
        borderWidth: 1,
      }}
      style={{ background: theme.cardAlt, cornerRadius: 16, borderColor: theme.border }}
    >
      {/* On a phone two buttons go under the text, so the reason keeps its width. */}
      <View
        layout={{
          flex: 1,
          minWidth: 220,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        }}
      >
        <Icon name="clock" size={13} color={theme.muted} />
        <View layout={{ flex: 1, paddingTop: 6, paddingBottom: 6 }}>
          <Text fontSize={12} color={theme.muted}>
            {m(msg("Waiting to be sent"))}
          </Text>
          <Text fontSize={14} color={theme.foreground} numberOfLines={1}>
            {cardAnswerText(answer) || (answer.questions[0]?.question ?? "")}
          </Text>
          {late === null ? null : (
            <Text fontSize={12} color={theme.muted}>
              {m(late.reason)}
            </Text>
          )}
        </View>
      </View>
      <View layout={{ flexDirection: "row", marginLeft: "auto" }}>
        {late?.canSend ? (
          <Button
            label={m(msg("Try again"))}
            tone="text"
            onPress={() => cardAnswers.sendNow(answer)}
          />
        ) : null}
        {/* Once it left, the server may have it. */}
        {answer.attempted ? null : (
          <Button
            label={m(msg("Take back"))}
            tone="text"
            onPress={() => void cardAnswers.takeBack(answer)}
          />
        )}
      </View>
    </View>
  );
}
