/** Fork: puts a question away until later, and leads to the ones that are. */
import { useAtomValue } from "@effect/atom-react";
import { snoozedLabel, snoozedShownAtom } from "@t3tools/client-runtime/state/question-snooze";
import { threadTitleSnoozes } from "@t3tools/client-runtime/state/thread-list";
import { isIndefiniteSnooze, snoozeWakeLabel } from "@t3tools/client-runtime/state/thread-settled";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { leadThreads } from "../../state/leadThreads.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, chooseOption } from "../../ui/uikit.ts";
import { chooseCustomSnooze } from "../home/threadListActions.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { leadCommandSucceeded } from "./leadThreadMenu.ts";

interface QuestionRef {
  readonly thread: ScopedThreadRef;
  readonly requestId: string;
}

/** The card's one control for it, with the choices of snoozing a thread. */
export function SnoozeQuestionButton({ thread, requestId }: QuestionRef) {
  const theme = useTheme();
  const m = useMessages();
  const canSnooze = useAtomValue(leadThreads.canSnoozeQuestionAtom(thread, requestId));
  const canTell = useAtomValue(leadThreads.canTellSnoozedQuestionAtom(thread, requestId));
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const config = useAtomValue(serverEnvironment.configValueAtom(thread.environmentId));
  if (!canSnooze || !canOperate || config === null) return null;
  const pickTime = async (title: string, allowTellBranch: boolean) => {
    const failed = m(msg("Could not snooze the question"));
    const choices = threadTitleSnoozes(new Date(), config.settings.snoozePresets, m);
    const items = [
      ...choices.map(({ title: label, subtitle }) => ({
        title: [label, subtitle].filter(Boolean).join(" · "),
        selected: false,
      })),
      { title: m(msg({ context: "custom snooze time" })`Custom…`), selected: false },
      ...(allowTellBranch
        ? [{ title: m(msg("Snooze and tell thread · Not an answer")), selected: false }]
        : []),
    ];
    const index = await chooseOption(title, items);
    if (allowTellBranch && index === choices.length + 1) {
      return pickTime(m(msg("Carries on with other work; not an answer")), false);
    }
    const preset = choices[index];
    const until = index === choices.length ? await chooseCustomSnooze() : preset?.pick();
    if (!until) {
      if (preset) alert(failed, m(msg("That snooze time has passed. Choose another time.")));
      return null;
    }
    return { until, tell: !allowTellBranch && canTell };
  };
  const choose = async () => {
    const failed = m(msg("Could not snooze the question"));
    const picked = await pickTime(m(msg("Snooze until")), canTell);
    if (picked === null) return;
    leadCommandSucceeded(
      await (picked.tell ? leadThreads.snoozeQuestionAndTell : leadThreads.snoozeQuestion)(
        appAtomRegistry,
        thread,
        requestId,
        picked.until,
        randomUUID,
      ),
      m,
      failed,
    );
  };
  return (
    <Pressable
      accessibilityTitle={m(msg("Snooze question"))}
      onPress={() => void choose()}
      layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
    >
      <Icon name="clock" size={15} color={theme.icon} />
    </Pressable>
  );
}

/** Beside a snoozed question: how long it stays away, and the way to have it back now. */
export function SnoozedUntil({
  thread,
  requestId,
  until,
  told = false,
}: QuestionRef & { readonly until: string; readonly told?: boolean }) {
  const theme = useTheme();
  const m = useMessages();
  const now = new Date(useNowMinuteMs()).toISOString();
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const wake = async () => {
    const result = await leadThreads.wakeQuestion(appAtomRegistry, thread, requestId, randomUUID);
    if (result !== null) {
      leadCommandSucceeded(result, m, m(msg("Could not bring the question back")));
    }
  };
  const status = isIndefiniteSnooze(until)
    ? m(msg({ context: "thread status" })`Snoozed`)
    : m(msg`Snoozed, ${{ remaining: snoozeWakeLabel(until, { now }, m) }} left`);
  return (
    <>
      <Text fontSize={12} color={theme.muted} numberOfLines={1} layout={{ flexShrink: 0 }}>
        {told ? `${status} · ${m(msg("Thread told"))}` : status}
      </Text>
      {canOperate ? (
        <Button label={m(msg("Wake now"))} tone="text" onPress={() => void wake()} />
      ) : null}
    </>
  );
}

/** The count of what is put away: a way to it, or what folds it open. */
export function SnoozedRow(props: {
  readonly count: number;
  readonly icon: string;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <Pressable
      accessibilityTitle={m(snoozedLabel(props.count))}
      onPress={props.onPress}
      layout={{
        minHeight: 44,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 12,
        paddingRight: 12,
      }}
    >
      <Icon name="clock" size={13} color={theme.muted} />
      <Text fontSize={12} color={theme.muted} layout={{ flex: 1 }}>
        {m(snoozedLabel(props.count))}
      </Text>
      <Icon name={props.icon} size={11} color={theme.iconMuted} />
    </Pressable>
  );
}

/** Above a composer: how many questions of the thread are put away, and the way to them. */
export function SnoozedQuestionsRow({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const count = useAtomValue(leadThreads.snoozedCountOfAtom(threadRef));
  return count === 0 ? null : (
    <SnoozedRow
      count={count}
      icon="chevron.right"
      onPress={() => {
        appAtomRegistry.set(snoozedShownAtom, true);
        navigation.push("NeedsYou");
      }}
    />
  );
}
