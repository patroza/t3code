/** Fork: answers that this device could not deliver yet, with the way to take one back. */
import type { CardAnswer } from "@t3tools/client-runtime/state/card-answer-state";
import { cardAnswerText } from "@t3tools/client-runtime/state/card-answers";
import { T, useGT } from "gt-react-native";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cardAnswers } from "../../state/cardAnswers";

export function LateAnswers(props: { readonly answers: ReadonlyArray<CardAnswer> }) {
  const gt = useGT();
  return props.answers.map((answer) => (
    <View
      key={answer.messageId}
      testID="late-answer"
      className="min-h-11 flex-row items-center gap-2 rounded-2xl border border-border bg-card px-3"
    >
      <SymbolView name="clock" size={13} tintColorClassName="accent-foreground-muted" />
      <View className="min-w-0 flex-1 py-1.5">
        <Text className="text-xs text-foreground-muted">
          <T>Waiting to be sent</T>
        </Text>
        <Text textRole="footnote" numberOfLines={1}>
          {cardAnswerText(answer) || answer.questions[0]?.question}
        </Text>
      </View>
      {/* Once it left, the server may have it. */}
      {answer.attempted ? null : (
        <Button
          label={gt`Take back`}
          tone="text"
          onPress={() => void cardAnswers.takeBack(answer)}
        />
      )}
    </View>
  ));
}
