import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  type PendingUserInputDraftAnswer,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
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
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListSection } from "../../components/ui/ListSection";
import { useProject, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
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
  readonly onInputFocusChange?: ((focused: boolean) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { thread, request } = props;
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  const dismiss = useAtomCommand(threadEnvironment.dismissUserInput, { reportFailure: false });
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  const question = request.questions[index];
  const drafts = seedUserInputDraftAnswers(request.questions, props.drafts);
  const answers = buildPendingUserInputAnswers(request.questions, drafts);
  const resumable = request.responseCapability !== "not_resumable";
  const disabled = !canOperate || !resumable || responding;
  const target = { threadId: thread.threadId, requestId: request.requestId };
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

  const settle = async (result: ReturnType<typeof respond> | ReturnType<typeof dismiss>) => {
    setResponding(true);
    setError(null);
    const settled = await result;
    // The card leaves with the request, so only a failure needs the controls back.
    if (settled._tag !== "Failure") return;
    setResponding(false);
    if (isAtomCommandInterrupted(settled)) return;
    setError(errorDisplayMessage(squashAtomCommandFailure(settled), m) ?? gt`Try again.`);
  };

  if (question === undefined) return null;
  const draft = drafts[question.id];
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
    void settle(respond({ environmentId: thread.environmentId, input: { ...target, answers } }));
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
            disabled={!canOperate || responding}
            onPress={() =>
              void settle(dismiss({ environmentId: thread.environmentId, input: target }))
            }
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
        {question.allowCustomAnswer === false ? null : (
          <TextInput
            key={question.id}
            accessibilityLabel={gt`Answer for ${{ title: props.title }}`}
            editable={!disabled}
            value={draft?.customAnswer ?? ""}
            onChangeText={(text) => change(setPendingUserInputCustomAnswer(question, draft, text))}
            onFocus={() => props.onInputFocusChange?.(true)}
            onBlur={() => props.onInputFocusChange?.(false)}
            placeholder={gt`Type your answer`}
            className="min-h-11 grow basis-36 rounded-2xl border border-input-border bg-input px-3.5 py-2.5 text-base"
          />
        )}
        <View className={question.allowCustomAnswer === false ? "grow" : undefined}>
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
