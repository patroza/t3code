/** Fork: answers that this device could not deliver yet, with the way to take one back. */
import type { CardAnswer } from "@t3tools/client-runtime/state/card-answer-state";
import { cardAnswerText } from "@t3tools/client-runtime/state/card-answers";
import { T, useGT } from "gt-react";
import { Clock3Icon } from "lucide-react";

import { cardAnswers } from "../../state/cardAnswersFork";
import { Button } from "../ui/button";

export function LateAnswers({ answers }: { answers: ReadonlyArray<CardAnswer> }) {
  const gt = useGT();
  if (answers.length === 0) return null;
  return (
    <ul
      aria-label={gt`Answers waiting to be sent`}
      data-testid="late-answers"
      className="mb-2 flex flex-col gap-1"
    >
      {answers.map((answer) => (
        <li
          key={answer.messageId}
          className="flex min-h-8 items-center gap-2 rounded-xl border border-dashed border-border px-3 text-xs text-muted-foreground"
        >
          <Clock3Icon aria-hidden className="size-3 shrink-0" />
          <span className="shrink-0">
            <T>Waiting to be sent</T>
          </span>
          <span dir="auto" className="min-w-0 flex-1 truncate">
            {cardAnswerText(answer) || answer.questions[0]?.question}
          </span>
          {/* Once it left, the server may have it. */}
          {answer.attempted ? null : (
            <Button size="xs" variant="ghost" onClick={() => void cardAnswers.takeBack(answer)}>
              <T>Take back</T>
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}
