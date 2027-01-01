/** Fork: answers that this device could not deliver yet, why, and what the user can do. */
import { useAtomValue } from "@effect/atom-react";
import type { CardAnswer } from "@t3tools/client-runtime/state/card-answer-state";
import { cardAnswerText } from "@t3tools/client-runtime/state/card-answers";
import { T, useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cardAnswers } from "../../state/cardAnswers";

export function LateAnswers(props: { readonly answers: ReadonlyArray<CardAnswer> }) {
  return props.answers.map((answer) => <LateAnswer key={answer.messageId} answer={answer} />);
}

function LateAnswer({ answer }: { readonly answer: CardAnswer }) {
  const gt = useGT();
  const m = useMessages();
  const late = useAtomValue(cardAnswers.lateAtom(answer));
  return (
    <View
      testID="late-answer"
      className="min-h-11 flex-row flex-wrap items-center rounded-2xl border border-border bg-card px-3"
    >
      {/* On a phone two buttons go under the text, so the reason keeps its width. */}
      <View className="shrink grow basis-[220px] flex-row items-center gap-2">
        <SymbolView name="clock" size={13} tintColorClassName="accent-foreground-muted" />
        <View className="min-w-0 flex-1 py-1.5">
          <Text className="text-xs text-foreground-muted">
            <T>Waiting to be sent</T>
          </Text>
          <Text textRole="footnote" numberOfLines={1}>
            {cardAnswerText(answer) || answer.questions[0]?.question}
          </Text>
          {late === null ? null : (
            <Text className="text-xs text-foreground-muted">{m(late.reason)}</Text>
          )}
        </View>
      </View>
      <View className="ml-auto flex-row">
        {late?.canSend ? (
          <Button label={gt`Try again`} tone="text" onPress={() => cardAnswers.sendNow(answer)} />
        ) : null}
        {/* Once it left, the server may have it. */}
        {answer.attempted ? null : (
          <Button
            label={gt`Take back`}
            tone="text"
            onPress={() => void cardAnswers.takeBack(answer)}
          />
        )}
      </View>
    </View>
  );
}
