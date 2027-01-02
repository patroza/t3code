import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  boxAnswering,
  boxQuestionLine,
  cardAnswerBoxAtom,
  cardAnswerBoxesAtom,
  leftInBoxAtom,
  takesTypedAnswer,
  writtenLine,
} from "@t3tools/client-runtime/state/card-answer-box";
import { cardRefusalAtom } from "@t3tools/client-runtime/state/card-answers";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  cardDraftsAtom,
  type LeadCard,
  leadCardPage,
  unshownLabel,
} from "@t3tools/client-runtime/state/lead-threads";
import {
  buildPendingUserInputAnswers,
  togglePendingUserInputOptionSelection,
} from "@t3tools/client-runtime/state/pending-user-input";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleHelpIcon,
  PencilIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { derivePendingUserInputProgress } from "../../pendingUserInput";
import { cardAnswers } from "../../state/cardAnswersFork";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { leadThreads, useIsLeadThread } from "../../state/leadThreads";
import { useEnvironmentScope } from "../../state/session";
import { ComposerPendingUserInputPanel } from "../chat/ComposerPendingUserInputPanel";
import { Button } from "../ui/button";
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
  onAnswerManually,
}: {
  child: LeadCard;
  request: ThreadPendingUserInput;
  /** Answers this question in the message box, with its voice and images. */
  onAnswerManually: (questionId: string) => void;
  /** Goes to where the question came up. */
  onShowPlace: () => void;
  /** That place is behind this very card. */
  foldsOnShow?: boolean;
  pager?: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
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
  const inBox = useAtomValue(
    cardAnswerBoxesAtom,
    (boxes) => boxAnswering(boxes, request.requestId)?.questionId ?? null,
  );
  const activeDraft = active === null ? undefined : drafts[active.id];
  const left = useAtomValue(leftInBoxAtom(request.requestId, active?.id ?? ""));
  const written = writtenLine(activeDraft, left, m);
  const needsSending = progress.canAdvance && (active?.multiSelect === true || written !== "");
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
          (!takesTypedAnswer(active) && !needsSending && progress.questionIndex === 0) ? null : (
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
              {!takesTypedAnswer(active) ? null : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={locked || inBox === active.id}
                  onClick={() => onAnswerManually(active.id)}
                >
                  <PencilIcon />
                  <T>Answer manually</T>
                </Button>
              )}
              <span dir="auto" className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
                {written}
              </span>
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
  const box = useAtomValue(cardAnswerBoxAtom(threadRef));
  const inBox = box?.requestId ?? null;
  // A card that the message box starts to answer comes up, whatever was selected before.
  const [selected, setSelected] = useState({ id: inBox, inBox });
  const setSelectedId = (id: string | null) => setSelected({ id, inBox });
  const page = leadCardPage(cards, selected.inBox === inBox ? selected.id : inBox);
  if (composerAsks || page === null) return null;
  const { card } = page;
  const showPlace = () => {
    askPlace(card);
    if (!card.own) onOpenThread(card.thread.threadId, card.thread.environmentId);
  };
  const pager = page.hasOthers ? (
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
      onAnswerManually={(questionId) => {
        const request = card.question;
        if (request === null) return;
        cardAnswers.openBox(threadRef, {
          thread: card.thread,
          request,
          questionId,
          fromList: false,
        });
      }}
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
  const m = useMessages();
  const { thread, workflows, unshown } = card;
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
        {unshown !== undefined ? (
          m(unshownLabel(unshown))
        ) : workflows.length === 0 ? (
          <T>It waits for something only you can do.</T>
        ) : (
          <T>A workflow on its machine waits for your answer.</T>
        )}
      </p>
      {card.waitsFor === null ? null : (
        <p className="text-xs text-muted-foreground">{card.waitsFor}</p>
      )}
      {unshown === undefined ? null : (
        <div className="mt-2 flex flex-wrap gap-2">
          {unshown.reason === "unloaded" ? (
            <Button size="sm" onClick={() => leadThreads.retryUnshown(appAtomRegistry, thread)}>
              <T>Try again</T>
            </Button>
          ) : null}
          <Button
            size="sm"
            variant={unshown.reason === "unloaded" ? "outline" : "default"}
            onClick={onShowPlace}
          >
            <T>Open thread</T>
          </Button>
        </div>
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

/** Right above the message box: which question it answers, and the way back to a message. */
function AnsweringLine({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const box = useAtomValue(cardAnswerBoxAtom(threadRef));
  const isClosed = useAtomValue(cardAnswers.isBoxClosedAtom(threadRef));
  const picked = useAtomValue(cardAnswers.boxPicksAtom(threadRef));
  const composerAsks = useAtomValue(leadThreads.composerAsksAtom(threadRef));
  // Here the composer is that question's own field until it is answered.
  if (box === null || composerAsks) return null;
  const line = boxQuestionLine(box);
  return (
    <div
      role="status"
      data-testid="answering-card"
      className="mb-2 flex min-h-8 items-center gap-2 rounded-xl border border-warning/50 bg-card ps-3 pe-1.5 text-xs"
    >
      <PencilIcon aria-hidden className="size-3 shrink-0 text-warning" />
      <span dir="auto" className="min-w-0 flex-1 truncate">
        {isClosed ? (
          <T>This question is closed. Your answer was not sent. ✕ makes it a message.</T>
        ) : picked === "" ? (
          gt`Answering: ${{ question: line }}`
        ) : (
          gt`Answering with “${{ option: picked }}”: ${{ question: line }}`
        )}
      </span>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={gt`Back to a normal message`}
        onClick={() => cardAnswers.leaveBox(threadRef)}
      >
        <XIcon className="size-3.5" />
      </Button>
    </div>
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
      <AnsweringLine threadRef={threadRef} />
    </>
  );
}
