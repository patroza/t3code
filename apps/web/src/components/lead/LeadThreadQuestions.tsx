import { useAtom, useAtomValue } from "@effect/atom-react";
import { cardRefusalAtom } from "@t3tools/client-runtime/state/card-answers";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  cardDraftsAtom,
  type LeadCard,
  leadCardPage,
} from "@t3tools/client-runtime/state/lead-threads";
import {
  buildPendingUserInputAnswers,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
} from "@t3tools/client-runtime/state/pending-user-input";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleHelpIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { derivePendingUserInputProgress } from "../../pendingUserInput";
import { cardAnswers } from "../../state/cardAnswersFork";
import { leadThreads, useIsLeadThread } from "../../state/leadThreads";
import { useEnvironmentScope } from "../../state/session";
import { ComposerPendingUserInputPanel } from "../chat/ComposerPendingUserInputPanel";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { LateAnswers } from "./LateAnswers";
import { LeadCatchUp } from "./LeadCatchUp";
import { LeadUpdates } from "./LeadUpdates";
import { openNeedsYou } from "./needsYouOpening";
import { askPlace, PlaceHeading, QuestionPlaceJump } from "./QuestionPlace";
import { SnoozedQuestionsRow, SnoozeQuestionButton } from "./SnoozeQuestion";

type OpenThread = (threadId: ThreadId, environmentId?: EnvironmentId) => void;

const NONE_RESPONDING: Array<RuntimeRequestId> = [];

export function QuestionCard({
  child,
  request,
  onShowPlace,
  foldsOnShow = false,
  pager,
}: {
  child: LeadCard;
  request: ThreadPendingUserInput;
  /** Goes to where the question came up. */
  onShowPlace: () => void;
  /** That place is behind this very card. */
  foldsOnShow?: boolean;
  pager?: ReactNode;
}) {
  const gt = useGT();
  const { thread } = child;
  const canRespond = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const [drafts, onDraftsChange] = useAtom(cardDraftsAtom(child.id));
  const [questionIndex, setQuestionIndex] = useState(0);
  const [collapsed, setCollapsed] = useState(false);
  // Also why the card is back: it closes at the press, before the server has the answer.
  const error = useAtomValue(cardRefusalAtom(request.requestId));
  const progress = derivePendingUserInputProgress(request.questions, drafts, questionIndex);
  const active = progress.activeQuestion;
  const locked = !canRespond || request.responseCapability === "not_resumable";

  const advance = () => {
    if (locked || !progress.canAdvance) return;
    if (!progress.isLastQuestion) {
      setQuestionIndex(progress.questionIndex + 1);
      return;
    }
    const answers = buildPendingUserInputAnswers(request.questions, drafts);
    if (answers === null) return;
    cardAnswers.answer(thread, request, answers, drafts);
  };

  // An option answers by itself; typed text and several choices need sending.
  const needsSending =
    progress.canAdvance && (active?.multiSelect === true || progress.customAnswer.trim() !== "");
  const collapseLabel = collapsed
    ? gt`Show the question and its options`
    : gt`Hide the question and its options`;

  const label = child.own ? gt`Question for you` : gt`Question from ${{ title: child.title }}`;

  return (
    <section
      aria-label={label}
      className="mb-2 overflow-hidden rounded-xl border border-warning/50 bg-card"
    >
      <div className="flex min-h-8 items-center gap-1 ps-3 pe-1.5 pt-1 text-sm font-medium">
        <CircleHelpIcon aria-hidden className="size-4 shrink-0 fill-warning text-card" />
        <span className="ms-1 flex min-w-0 flex-1 items-center pe-2">
          <PlaceHeading
            title={child.title}
            text={child.own ? label : child.title}
            onShow={() => {
              if (foldsOnShow) setCollapsed(true);
              onShowPlace();
            }}
          />
          {child.machine === null ? null : (
            <span className="ms-2 max-w-1/3 shrink-0 truncate text-xs font-normal text-muted-foreground">
              {child.machine}
            </span>
          )}
          {request.questions.length > 1 ? (
            <span className="ms-2 shrink-0 text-xs font-normal text-muted-foreground tabular-nums">
              {progress.questionIndex + 1}/{request.questions.length}
            </span>
          ) : null}
        </span>
        {pager}
        <SnoozeQuestionButton thread={thread} requestId={request.requestId} />
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={collapseLabel}
          aria-expanded={!collapsed}
          onClick={() => setCollapsed(!collapsed)}
        >
          <ChevronDownIcon className={collapsed ? "size-3.5 rotate-180" : "size-3.5"} />
        </Button>
        {request.dismissible ? (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Dismiss question without answering`}
            disabled={!canRespond}
            onClick={() => cardAnswers.answer(thread, request, null, drafts)}
          >
            <XIcon className="size-3.5" />
          </Button>
        ) : null}
      </div>
      {collapsed ? null : (
        // The panel's own header repeats this one's controls under the question's short label.
        <div className="[&_[data-pending-user-input-toggle]]:hidden [&_div:has(>[data-slot=scroll-area-viewport])]:max-h-[min(36rem,55dvh)]">
          <ComposerPendingUserInputPanel
            pendingUserInputs={[request]}
            cwd={undefined}
            threadRef={thread}
            disabled={!canRespond}
            respondingRequestIds={NONE_RESPONDING}
            answers={drafts}
            questionIndex={progress.questionIndex}
            onToggleOption={(questionId, optionValue) => {
              const question = request.questions.find((candidate) => candidate.id === questionId);
              if (question === undefined || locked) return false;
              onDraftsChange({
                ...drafts,
                [questionId]: togglePendingUserInputOptionSelection(
                  question,
                  drafts[questionId],
                  optionValue,
                ),
              });
              return true;
            }}
            onAdvance={advance}
            onDismiss={() => {}}
          />
          {active === null ||
          (active.allowCustomAnswer === false &&
            !needsSending &&
            progress.questionIndex === 0) ? null : (
            <form
              data-testid="card-answer"
              className="flex items-center gap-2 px-3 pt-1 pb-2.5"
              onSubmit={(event) => {
                event.preventDefault();
                advance();
              }}
            >
              {progress.questionIndex === 0 ? null : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setQuestionIndex(progress.questionIndex - 1)}
                >
                  <T>Back</T>
                </Button>
              )}
              {active.allowCustomAnswer === false ? (
                <span className="flex-1" />
              ) : (
                <Input
                  size="sm"
                  className="flex-1"
                  aria-label={gt`Answer for ${{ title: child.title }}`}
                  placeholder={gt`Or type another answer`}
                  disabled={locked}
                  value={progress.customAnswer}
                  onChange={(event) =>
                    onDraftsChange({
                      ...drafts,
                      [active.id]: setPendingUserInputCustomAnswer(
                        active,
                        drafts[active.id],
                        event.currentTarget.value,
                      ),
                    })
                  }
                />
              )}
              {needsSending ? (
                <Button type="submit" size="sm" disabled={locked}>
                  {progress.isLastQuestion ? <T>Answer</T> : <T>Next</T>}
                </Button>
              ) : null}
            </form>
          )}
        </div>
      )}
      {error === null ? null : (
        <p role="alert" className="px-3 pb-2.5 text-xs text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}

function Questions({
  threadRef,
  onOpenThread,
}: {
  threadRef: ScopedThreadRef;
  onOpenThread: OpenThread;
}) {
  const gt = useGT();
  const cards = useAtomValue(leadThreads.cardsAtom(threadRef));
  // A question that blocks the thread already docks here and owns the number keys.
  const composerAsks = useAtomValue(leadThreads.composerAsksAtom(threadRef));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const page = leadCardPage(cards, selectedId);
  if (composerAsks || page === null) return null;
  const { card } = page;
  const showPlace = () => {
    askPlace(card);
    if (!card.own) onOpenThread(card.thread.threadId, card.thread.environmentId);
  };
  const pager =
    page.count > 1 ? (
      <span className="flex shrink-0 items-center text-xs font-normal text-muted-foreground tabular-nums">
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Previous question`}
          onClick={() => setSelectedId(page.previousId)}
        >
          <ChevronLeftIcon className="size-3.5" />
        </Button>
        {gt`${{ index: page.position }} of ${{ count: page.count }}`}
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Next question`}
          onClick={() => setSelectedId(page.nextId)}
        >
          <ChevronRightIcon className="size-3.5" />
        </Button>
      </span>
    ) : null;
  if (card.question === null) {
    return <WaitCard key={card.id} card={card} onShowPlace={showPlace} pager={pager} />;
  }
  return (
    <QuestionCard
      key={card.id}
      child={card}
      request={card.question}
      onShowPlace={showPlace}
      foldsOnShow={card.own}
      pager={pager}
    />
  );
}

/** A wait only the user can end that asks nothing here, with the way to where it does. */
export function WaitCard({
  card,
  onShowPlace,
  pager,
}: {
  card: LeadCard;
  onShowPlace: () => void;
  pager?: ReactNode;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { thread, workflows } = card;
  return (
    <section
      aria-label={gt`${{ title: card.title }} needs you`}
      className="mb-2 rounded-xl border border-warning/50 bg-card px-3 pt-1 pb-2.5"
    >
      <div className="flex min-h-8 items-center gap-1 text-sm font-medium">
        <CircleHelpIcon aria-hidden className="size-4 shrink-0 fill-warning text-card" />
        <span className="ms-1 flex min-w-0 flex-1 items-center pe-2">
          <PlaceHeading title={card.title} text={card.title} onShow={onShowPlace} />
          {card.machine === null ? null : (
            <span className="ms-2 max-w-1/3 shrink-0 truncate text-xs font-normal text-muted-foreground">
              {card.machine}
            </span>
          )}
        </span>
        {pager}
      </div>
      <p className="text-sm">
        {workflows.length === 0 ? (
          <T>It waits for something only you can do.</T>
        ) : (
          <T>A workflow on its machine waits for your answer.</T>
        )}
      </p>
      {card.waitsFor === null ? null : (
        <p className="text-xs text-muted-foreground">{card.waitsFor}</p>
      )}
      {workflows.length === 0 ? null : (
        <div className="mt-2 flex flex-wrap gap-2">
          {workflows.map(({ runId, title }) => (
            <Button
              key={runId}
              size="sm"
              onClick={() =>
                void navigate({
                  to: "/workflows",
                  search: { env: thread.environmentId, run: runId },
                })
              }
            >
              {title}
            </Button>
          ))}
        </div>
      )}
    </section>
  );
}

function ThreadLateAnswers({ threadRef }: { threadRef: ScopedThreadRef }) {
  return <LateAnswers answers={useAtomValue(leadThreads.lateAnswersAtom(threadRef))} />;
}

/** ChatView's hook above the composer: the catch-up offer, `ask_user` cards and what threads ask. */
export function LeadThreadQuestions({
  threadRef,
  onOpenThread,
}: {
  threadRef: ScopedThreadRef | null;
  onOpenThread: OpenThread;
}) {
  const isLead = useIsLeadThread(threadRef);
  if (threadRef === null) return null;
  return (
    <>
      <QuestionPlaceJump threadRef={threadRef} />
      {isLead ? (
        <>
          <LeadCatchUp threadRef={threadRef} />
          <LeadUpdates threadRef={threadRef} />
        </>
      ) : null}
      <ThreadLateAnswers threadRef={threadRef} />
      <SnoozedQuestionsRow threadRef={threadRef} onOpen={openNeedsYou} />
      <Questions key={threadKey(threadRef)} threadRef={threadRef} onOpenThread={onOpenThread} />
    </>
  );
}
