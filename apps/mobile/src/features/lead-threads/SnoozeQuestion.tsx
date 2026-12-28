/** Fork: puts a question away until later, and leads to the ones that are. */
import { useAtomValue } from "@effect/atom-react";
import { snoozedLabel, snoozedShownAtom } from "@t3tools/client-runtime/state/question-snooze";
import { threadTitleSnoozes } from "@t3tools/client-runtime/state/thread-list";
import { isIndefiniteSnooze, snoozeWakeLabel } from "@t3tools/client-runtime/state/thread-settled";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigation } from "@react-navigation/native";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { useNowMinuteMs } from "../../lib/clock";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { leadThreads } from "../../state/leadThreads";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { CustomSnoozeSheet } from "../threads/CustomSnoozeSheet";
import { leadCommandSucceeded } from "./leadThreadMenu";

interface QuestionRef {
  readonly thread: ScopedThreadRef;
  readonly requestId: string;
}

const TELL_PREFIX = "tell:";

/** The card's one control for it, with the choices of snoozing a thread. */
export function SnoozeQuestionButton({ thread, requestId }: QuestionRef) {
  const gt = useGT();
  const m = useMessages();
  // The menu is native and built before it opens, so its times follow the clock.
  const nowMs = useNowMinuteMs();
  const [customMode, setCustomMode] = useState<"only" | "tell" | null>(null);
  const canSnooze = useAtomValue(leadThreads.canSnoozeQuestionAtom(thread, requestId));
  const canTell = useAtomValue(leadThreads.canTellSnoozedQuestionAtom(thread, requestId));
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(thread.environmentId));
  if (!canSnooze || !canOperate || settings === null) return null;
  const choices = threadTitleSnoozes(new Date(nowMs), settings.snoozePresets, m);
  const snooze = async (until: string, tell: boolean) => {
    const result = await (tell ? leadThreads.snoozeQuestionAndTell : leadThreads.snoozeQuestion)(
      appAtomRegistry,
      thread,
      requestId,
      until,
      uuidv4,
    );
    leadCommandSucceeded(result, m, gt`Could not snooze the question`);
  };
  const customTitle = gt({ context: "custom snooze time" })`Custom…`;
  return (
    <>
      <Menu
        accessible
        accessibilityLabel={gt`Snooze question`}
        actions={[
          ...choices.map(({ id, title, subtitle }) => ({ id, title, subtitle })),
          { id: "custom", title: customTitle },
          ...(canTell
            ? [
                {
                  id: "tell",
                  title: gt`Snooze and tell thread`,
                  subtitle: gt`Carries on with other work; not an answer`,
                  subactions: [
                    ...choices.map(({ id, title, subtitle }) => ({
                      id: `${TELL_PREFIX}${id}`,
                      title,
                      subtitle,
                    })),
                    { id: `${TELL_PREFIX}custom`, title: customTitle },
                  ],
                },
              ]
            : []),
        ]}
        onPressAction={({ nativeEvent }) => {
          const tell = nativeEvent.event.startsWith(TELL_PREFIX);
          const actionId = tell ? nativeEvent.event.slice(TELL_PREFIX.length) : nativeEvent.event;
          if (actionId === "custom") {
            setCustomMode(tell ? "tell" : "only");
            return;
          }
          const until = choices.find(({ id }) => id === actionId)?.pick();
          if (until !== undefined) void snooze(until, tell);
          else {
            Dialog.alert(
              gt`Could not snooze the question`,
              gt`That snooze time has passed. Choose another time.`,
            );
          }
        }}
      >
        <View testID="snooze-question" className="size-11 items-center justify-center">
          <SymbolView name="clock" size={15} tintColorClassName="accent-foreground-muted" />
        </View>
      </Menu>
      {customMode !== null ? (
        <CustomSnoozeSheet
          onClose={() => setCustomMode(null)}
          onSnooze={(until) => void snooze(until, customMode === "tell")}
        />
      ) : null}
    </>
  );
}

/** Beside a snoozed question: how long it stays away, and the way to have it back now. */
export function SnoozedUntil({
  thread,
  requestId,
  until,
  told = false,
}: QuestionRef & { readonly until: string; readonly told?: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const now = new Date(useNowMinuteMs()).toISOString();
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const wake = async () => {
    const result = await leadThreads.wakeQuestion(appAtomRegistry, thread, requestId, uuidv4);
    if (result !== null) leadCommandSucceeded(result, m, gt`Could not bring the question back`);
  };
  return (
    <View className="ml-auto shrink-0 flex-row items-center pl-2">
      <Text className="text-xs text-foreground-muted">
        {isIndefiniteSnooze(until)
          ? gt({ context: "thread status" })`Snoozed`
          : gt`Snoozed, ${{ remaining: snoozeWakeLabel(until, { now }, m) }} left`}
      </Text>
      {told ? (
        <Text testID="snoozed-thread-told" className="text-xs text-foreground-muted">
          {" "}
          · <T>Thread told</T>
        </Text>
      ) : null}
      <Pressable
        testID="wake-question"
        accessibilityRole="button"
        disabled={!canOperate}
        className="min-h-11 justify-center px-3 active:opacity-70"
        onPress={() => void wake()}
      >
        <Text className="font-t3-bold text-xs">
          <T>Wake now</T>
        </Text>
      </Pressable>
    </View>
  );
}

/** Above a composer: how many questions of the thread are put away, and the way to them. */
export function SnoozedQuestionsRow({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const navigation = useNavigation();
  const count = useAtomValue(leadThreads.snoozedCountOfAtom(threadRef));
  if (count === 0) return null;
  return (
    <Pressable
      testID="snoozed-questions"
      accessibilityRole="button"
      className="mx-4 mb-1 min-h-11 flex-row items-center gap-2 px-4 active:opacity-70"
      onPress={() => {
        appAtomRegistry.set(snoozedShownAtom, true);
        navigation.navigate("NeedsYou");
      }}
    >
      <SymbolView name="clock" size={13} tintColorClassName="accent-foreground-muted" />
      <Text className="text-xs text-foreground-muted">{m(snoozedLabel(count))}</Text>
      <SymbolView name="chevron.right" size={11} tintColorClassName="accent-foreground-muted" />
    </Pressable>
  );
}
