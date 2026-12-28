import { useAtomValue } from "@effect/atom-react";
import {
  answerImagesLabel,
  boxAnswering,
  cardAnswerBoxesAtom,
  takesTypedAnswer,
} from "@t3tools/client-runtime/state/card-answer-box";
import { cardRefusalAtom } from "@t3tools/client-runtime/state/card-answers";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  type PendingUserInputDraftAnswer,
  togglePendingUserInputOptionSelection,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  seedUserInputDraftAnswers,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { markdownFieldsDirection } from "@t3tools/shared/textDirection";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListSection } from "../../components/ui/ListSection";
import { cardAnswers } from "../../state/cardAnswers";
import { useProject, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { QuestionText } from "../threads/PendingUserInputCard";
import { CardOption } from "./CardOption";
import { CardScroll } from "./CardScroll";

type LeadQuestionDrafts = Record<string, PendingUserInputDraftAnswer>;

/** One child's question, answered from its lead. Attachments need the child's own screen. */
export function LeadChildQuestion(props: {
  readonly thread: ScopedThreadRef;
  readonly title: string;
  readonly request: ThreadPendingUserInput;
  readonly drafts: LeadQuestionDrafts;
  readonly onDraftsChange: (drafts: LeadQuestionDrafts) => void;
  readonly onAnswerManually: (questionId: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { thread, request } = props;
  const inBox = useAtomValue(
    cardAnswerBoxesAtom,
    (boxes) => boxAnswering(boxes, request.requestId)?.questionId ?? null,
  );
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  // Also why the card is back: it closes at the press, before the server has the answer.
  const error = useAtomValue(cardRefusalAtom(request.requestId));
  const [index, setIndex] = useState(0);
  const question = request.questions[index];
  const drafts = seedUserInputDraftAnswers(request.questions, props.drafts);
  const answers = buildPendingUserInputAnswers(request.questions, drafts);
  const resumable = request.responseCapability !== "not_resumable";
  const disabled = !canOperate || !resumable;
  const shell = useQuietThreadShell(thread);
  const project = useProject(
    shell === null ? null : { environmentId: thread.environmentId, projectId: shell.projectId },
  );
  const text = {
    environmentId: thread.environmentId,
    threadId: thread.threadId,
    workspaceRoot: shell?.worktreePath ?? project?.workspaceRoot ?? null,
    setDirection: markdownFieldsDirection(
      request.questions.flatMap((question) => [
        question.question,
        ...question.options.flatMap((option) => [option.label, option.description ?? ""]),
      ]),
    ),
    preserveSoftBreaks: true,
  };

  if (question === undefined) return null;
  const draft = drafts[question.id];
  const images = props.drafts[question.id]?.attachmentCount ?? 0;
  const written = [draft?.customAnswer?.trim(), images === 0 ? "" : m(answerImagesLabel(images))]
    .filter(Boolean)
    .join(" · ");
  const change = (next: PendingUserInputDraftAnswer) =>
    props.onDraftsChange({ ...props.drafts, [question.id]: next });
  const isLast = index === request.questions.length - 1;
  const answered = buildPendingUserInputAnswers([question], drafts) !== null;
  const ready = isLast ? answers !== null : answered;
  const advance = () => {
    if (disabled || !ready) return;
    if (!isLast) {
      setIndex(index + 1);
      return;
    }
    if (answers === null) return;
    cardAnswers.answer(thread, request, answers, drafts);
  };

  return (
    <View className="min-h-0 shrink gap-2">
      <CardScroll key={question.id}>
        {resumable ? null : (
          <Text className="text-sm text-foreground-muted">
            <T>
              The provider process for this request is no longer available. Interrupt or restart the
              run to continue.
            </T>
          </Text>
        )}
        <QuestionText {...text} markdown={question.question} />
        {question.multiSelect ? (
          <Text textRole="footnote" className="text-foreground-secondary">
            <T>Select all that apply</T>
          </Text>
        ) : null}
        {question.options.length === 0 ? null : (
          <ListSection separated>
            {question.options.map((option) => {
              const value = option.value ?? option.label.trim();
              const selected = isPendingUserInputOptionSelected(question, draft, value);
              const description =
                option.description !== option.label ? option.description : undefined;
              const choose = () =>
                change(togglePendingUserInputOptionSelection(question, draft, value));
              return (
                <CardOption
                  key={value}
                  dense
                  label={option.label}
                  description={description}
                  multiSelect={question.multiSelect}
                  selected={selected}
                  disabled={disabled}
                  onPress={choose}
                >
                  {description ? (
                    <QuestionText
                      {...text}
                      markdown={description}
                      onDescriptionPress={disabled ? undefined : choose}
                      isDescription
                    />
                  ) : null}
                </CardOption>
              );
            })}
          </ListSection>
        )}
        {request.dismissible ? (
          <Button
            label={gt`Dismiss without answering`}
            tone="text"
            disabled={!canOperate}
            onPress={() => cardAnswers.answer(thread, request, null, drafts)}
          />
        ) : null}
      </CardScroll>
      {/* Outside the scrolling part, and one row with the field: whoever types sees the button. */}
      <View testID="card-answer" className="flex-row flex-wrap items-center gap-2">
        {index === 0 ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Previous question`}
            className="size-11 items-center justify-center rounded-full bg-secondary active:opacity-70"
            onPress={() => setIndex(index - 1)}
          >
            <SymbolView name="chevron.left" size={13} tintColorClassName="accent-foreground" />
          </Pressable>
        )}
        {takesTypedAnswer(question) ? (
          <Button
            label={gt`Answer manually`}
            disabled={disabled || inBox === question.id}
            onPress={() => props.onAnswerManually(question.id)}
          />
        ) : null}
        <View className="grow">
          <Button
            label={
              isLast
                ? request.questions.length === 1
                  ? gt`Submit answer`
                  : gt`Submit answers`
                : gt`Next`
            }
            fullWidth
            tone={ready ? "primary" : "secondary"}
            disabled={disabled || !ready}
            onPress={advance}
          />
        </View>
      </View>
      {written === "" ? null : (
        <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
          {written}
        </Text>
      )}
      {request.questions.length === 1 ? null : (
        <Text className="text-center text-xs text-foreground-muted">
          {gt`${{ index: index + 1 }} of ${{ count: request.questions.length }}`}
        </Text>
      )}
      {error === null ? null : (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="text-sm text-danger-foreground"
        >
          {error}
        </Text>
      )}
    </View>
  );
}
