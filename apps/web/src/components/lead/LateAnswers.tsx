/** Fork: answers that this device could not deliver yet, why, and what the user can do. */
import { useAtomValue } from "@effect/atom-react";
import type { CardAnswer } from "@t3tools/client-runtime/state/card-answer-state";
import { cardAnswerText } from "@t3tools/client-runtime/state/card-answers";
import { T, useGT, useMessages } from "gt-react";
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
        <LateAnswer key={answer.messageId} answer={answer} />
      ))}
    </ul>
  );
}

function LateAnswer({ answer }: { answer: CardAnswer }) {
  const m = useMessages();
  const late = useAtomValue(cardAnswers.lateAtom(answer));
  return (
    <li className="flex min-h-8 flex-wrap items-center gap-x-2 rounded-xl border border-dashed border-border px-3 py-1 text-xs text-muted-foreground">
      {/* Below this width the buttons go under the text, so the answer stays readable. */}
      <div className="flex min-w-56 flex-1 items-start gap-2">
        <Clock3Icon aria-hidden className="mt-0.5 size-3 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="flex gap-2">
            <span className="shrink-0">
              <T>Waiting to be sent</T>
            </span>
            <span dir="auto" className="min-w-0 flex-1 truncate">
              {cardAnswerText(answer) || answer.questions[0]?.question}
            </span>
          </div>
          {late === null ? null : <p>{m(late.reason)}</p>}
        </div>
      </div>
      <div className="ms-auto flex">
        {late?.canSend ? (
          <Button size="xs" variant="ghost" onClick={() => cardAnswers.sendNow(answer)}>
            <T>Try again</T>
          </Button>
        ) : null}
        {/* Once it left, the server may have it. */}
        {answer.attempted ? null : (
          <Button size="xs" variant="ghost" onClick={() => void cardAnswers.takeBack(answer)}>
            <T>Take back</T>
          </Button>
        )}
      </div>
    </li>
  );
}
