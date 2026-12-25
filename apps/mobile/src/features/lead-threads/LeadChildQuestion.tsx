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
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListSection } from "../../components/ui/ListSection";
import { cn } from "../../lib/cn";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

export type LeadQuestionDrafts = Record<string, PendingUserInputDraftAnswer>;

/** One child's question, answered from its lead. Attachments need the child's own screen. */
export function LeadChildQuestion(props: {
  readonly thread: ScopedThreadRef;
  readonly title: string;
  readonly request: ThreadPendingUserInput;
  readonly drafts: LeadQuestionDrafts;
  readonly onDraftsChange: (drafts: LeadQuestionDrafts) => void;
  readonly onInputFocusChange: (focused: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { thread, request } = props;
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  const dismiss = useAtomCommand(threadEnvironment.dismissUserInput, { reportFailure: false });
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const drafts = seedUserInputDraftAnswers(request.questions, props.drafts);
  const answers = buildPendingUserInputAnswers(request.questions, drafts);
  const resumable = request.responseCapability !== "not_resumable";
  const disabled = !canOperate || !resumable || responding;
  const target = { threadId: thread.threadId, requestId: request.requestId };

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

  return (
    <View className="gap-2.5">
      {resumable ? null : (
        <Text className="text-sm text-foreground-muted">
          <T>
            The provider process for this request is no longer available. Interrupt or restart the
            run to continue.
          </T>
        </Text>
      )}
      {request.questions.map((question) => {
        const draft = drafts[question.id];
        const change = (next: PendingUserInputDraftAnswer) =>
          props.onDraftsChange({ ...props.drafts, [question.id]: next });
        return (
          <View key={question.id} className="gap-2">
            <Text textRole="body">{question.question}</Text>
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
                  return (
                    <Pressable
                      key={value}
                      accessibilityRole={question.multiSelect ? "checkbox" : "radio"}
                      accessibilityState={{ checked: selected, disabled }}
                      disabled={disabled}
                      className={cn(
                        "min-h-12 flex-row items-center gap-3 px-4 py-2.5 active:bg-subtle",
                        disabled && "opacity-45",
                      )}
                      onPress={() =>
                        change(togglePendingUserInputOptionSelection(question, draft, value))
                      }
                    >
                      <View className="min-w-0 flex-1 gap-0.5">
                        <Text textRole="body">{option.label}</Text>
                        {option.description && option.description !== option.label ? (
                          <Text textRole="footnote" className="text-foreground-secondary">
                            {option.description}
                          </Text>
                        ) : null}
                      </View>
                      <View className="size-6 items-center justify-center">
                        {selected ? (
                          <SymbolView
                            name="checkmark"
                            size={18}
                            tintColorClassName="accent-primary-text"
                            type="monochrome"
                          />
                        ) : null}
                      </View>
                    </Pressable>
                  );
                })}
              </ListSection>
            )}
            {question.allowCustomAnswer === false ? null : (
              <TextInput
                accessibilityLabel={gt`Answer for ${{ title: props.title }}`}
                editable={!disabled}
                value={draft?.customAnswer ?? ""}
                onChangeText={(text) =>
                  change(setPendingUserInputCustomAnswer(question, draft, text))
                }
                onFocus={() => props.onInputFocusChange(true)}
                onBlur={() => props.onInputFocusChange(false)}
                placeholder={
                  question.options.length === 0 ? gt`Type your answer` : gt`Or type a custom answer`
                }
                className="min-h-12 rounded-2xl border border-input-border bg-input px-3.5 py-3 text-base"
              />
            )}
          </View>
        );
      })}
      <Button
        label={request.questions.length === 1 ? gt`Submit answer` : gt`Submit answers`}
        fullWidth
        tone={answers === null ? "secondary" : "primary"}
        disabled={disabled || answers === null}
        onPress={() => {
          if (answers === null) return;
          void settle(
            respond({ environmentId: thread.environmentId, input: { ...target, answers } }),
          );
        }}
      />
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
