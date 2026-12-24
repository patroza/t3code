import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { LeadChild } from "@t3tools/client-runtime/state/lead-threads";
import {
  buildPendingUserInputAnswers,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { derivePendingUserInputProgress } from "../../pendingUserInput";
import { useQuietThreadShellSelector } from "../../state/entities";
import { leadThreads, useIsLeadThread } from "../../state/leadThreads";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { ComposerBanner } from "../chat/ComposerBanner";
import { ComposerPendingUserInputPanel } from "../chat/ComposerPendingUserInputPanel";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";

type OpenThread = (threadId: ThreadId, environmentId?: EnvironmentId) => void;
type AskingChild = LeadChild & { readonly question: ThreadPendingUserInput };
type Drafts = Record<string, PendingUserInputDraftAnswer>;

const NO_DRAFTS: Drafts = {};

function ChildQuestion({
  child,
  drafts,
  onDraftsChange,
}: {
  child: AskingChild;
  drafts: Drafts;
  onDraftsChange: (drafts: Drafts) => void;
}) {
  const gt = useGT();
  const { thread, question: request } = child;
  const canRespond = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  const dismiss = useAtomCommand(threadEnvironment.dismissUserInput, { reportFailure: false });
  const [questionIndex, setQuestionIndex] = useState(0);
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const progress = derivePendingUserInputProgress(request.questions, drafts, questionIndex);
  const active = progress.activeQuestion;
  const locked = !canRespond || responding || request.responseCapability === "not_resumable";

  const settle = async (send: () => ReturnType<typeof respond> | ReturnType<typeof dismiss>) => {
    setResponding(true);
    setError(null);
    const result = await send();
    // The card leaves with the request, so only a failure needs the controls back.
    if (result._tag !== "Failure") return;
    setResponding(false);
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(failure instanceof Error ? failure.message : gt`Failed to submit the answer.`);
  };
  const advance = () => {
    if (locked || !progress.canAdvance) return;
    if (!progress.isLastQuestion) {
      setQuestionIndex(progress.questionIndex + 1);
      return;
    }
    const answers = buildPendingUserInputAnswers(request.questions, drafts);
    if (answers === null) return;
    void settle(() =>
      respond({
        environmentId: thread.environmentId,
        input: { threadId: thread.threadId, requestId: request.requestId, answers },
      }),
    );
  };

  return (
    <>
      <ComposerPendingUserInputPanel
        pendingUserInputs={[request]}
        cwd={undefined}
        threadRef={thread}
        disabled={!canRespond}
        respondingRequestIds={responding ? [request.requestId] : []}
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
        onDismiss={() =>
          void settle(() =>
            dismiss({
              environmentId: thread.environmentId,
              input: { threadId: thread.threadId, requestId: request.requestId },
            }),
          )
        }
      />
      {active === null ? null : (
        <form
          className="flex items-center gap-2 px-4 pt-1 pb-3"
          onSubmit={(event) => {
            event.preventDefault();
            advance();
          }}
        >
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
          <Button type="submit" size="sm" disabled={locked || !progress.canAdvance}>
            {progress.isLastQuestion ? <T>Answer</T> : <T>Next</T>}
          </Button>
        </form>
      )}
      {error === null ? null : (
        <p role="alert" className="px-4 pb-3 text-xs text-destructive">
          {error}
        </p>
      )}
    </>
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
  const children = useAtomValue(leadThreads.childrenAtom(threadRef));
  // The lead's own question already docks here and owns the number keys.
  const leadAsks = useQuietThreadShellSelector(
    threadRef,
    (shell) => shell?.hasPendingUserInput === true,
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Kept per request, so paging between children never loses a half-typed answer.
  const [drafts, setDrafts] = useState<Record<string, Drafts>>({});
  const asking = children.filter((child): child is AskingChild => child.question !== null);
  if (leadAsks || asking.length === 0) return null;
  const index = Math.max(
    0,
    asking.findIndex((child) => child.question.requestId === selectedId),
  );
  const child = asking[index]!;
  const requestId = child.question.requestId;
  const select = (offset: number) =>
    setSelectedId(asking[(index + offset + asking.length) % asking.length]!.question.requestId);
  return (
    <section
      aria-label={gt`Question from ${{ title: child.title }}`}
      className="mb-2 overflow-hidden rounded-xl border border-warning/50 bg-card"
    >
      <div className="flex items-center gap-1 px-4 pt-2 text-sm font-medium">
        <span className="min-w-0 flex-1 truncate">
          <InlineButton
            onClick={() => onOpenThread(child.thread.threadId, child.thread.environmentId)}
          >
            {child.title}
          </InlineButton>
        </span>
        {asking.length > 1 ? (
          <span className="flex shrink-0 items-center text-xs text-muted-foreground tabular-nums">
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Previous question`}
              onClick={() => select(-1)}
            >
              <ChevronLeftIcon className="size-3.5" />
            </Button>
            {gt`${{ index: index + 1 }} of ${{ count: asking.length }}`}
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Next question`}
              onClick={() => select(1)}
            >
              <ChevronRightIcon className="size-3.5" />
            </Button>
          </span>
        ) : null}
      </div>
      <ComposerBanner.Root variant="info">
        <ChildQuestion
          key={requestId}
          child={child}
          drafts={drafts[requestId] ?? NO_DRAFTS}
          onDraftsChange={(next) => setDrafts((current) => ({ ...current, [requestId]: next }))}
        />
      </ComposerBanner.Root>
    </section>
  );
}

/** ChatView's hook above the composer: what a lead's threads ask, answered in the lead. */
export function LeadThreadQuestions({
  threadRef,
  onOpenThread,
}: {
  threadRef: ScopedThreadRef | null;
  onOpenThread: OpenThread;
}) {
  const isLead = useIsLeadThread(threadRef);
  if (threadRef === null || !isLead) return null;
  return <Questions key={threadKey(threadRef)} threadRef={threadRef} onOpenThread={onOpenThread} />;
}
