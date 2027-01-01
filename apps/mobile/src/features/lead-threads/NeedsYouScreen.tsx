import { useAtom, useAtomMount, useAtomValue } from "@effect/atom-react";
import { cardAnswersAtom, lateOf } from "@t3tools/client-runtime/state/card-answer-state";
import { type NeedsYouEntry, waitingSinceLabel } from "@t3tools/client-runtime/state/lead-threads";
import { snoozedLabel, snoozedShownAtom } from "@t3tools/client-runtime/state/question-snooze";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useState } from "react";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { cardAnswers } from "../../state/cardAnswers";
import { leadFamiliesAtom, leadThreads, overviewAtom } from "../../state/leadThreads";
import { ChildApproval } from "../threads/ChildThreadApprovals";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import { useOpenFromList } from "./CardFold";
import { ApprovalHeading } from "./ApprovalHeading";
import { useListCardMaxHeight } from "./cardHeight";
import { LateAnswers } from "./LateAnswers";
import { LeadCardView } from "./LeadThreadDock";
import { OverviewGroup, OverviewHeading } from "./Overview";
import { SnoozedUntil } from "./SnoozeQuestion";

function WaitingSince({ since }: { readonly since: string }) {
  const m = useMessages();
  const formatTime = useMessageTimeFormatter();
  return (
    <Text
      testID="needs-you-since"
      accessibilityLabel={m(waitingSinceLabel(formatTime(since)))}
      className="ml-auto shrink-0 py-1 pl-2 text-xs text-foreground-muted"
    >
      <RelativeTime timestamp={since} />
    </Text>
  );
}

function Entry({ entry }: { readonly entry: NeedsYouEntry }) {
  const gt = useGT();
  const { openThread, openQuestion, answerManually } = useOpenFromList();
  const maxHeight = useListCardMaxHeight();
  const showPlace = () => openQuestion(entry);
  const { lead, card, approval, since, until } = entry;
  const requestId = (approval ?? card.question)?.requestId;
  return (
    <View>
      <View className="flex-row items-center px-1">
        {lead === null ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Open ${{ title: lead.title }}`}
            className="min-h-11 min-w-0 shrink flex-row items-center gap-2 active:opacity-70"
            onPress={() => openThread(lead.ref)}
          >
            <SymbolView
              name="point.3.connected.trianglepath.dotted"
              size={13}
              tintColorClassName="accent-foreground-muted"
            />
            <Text className="min-w-0 shrink text-xs text-foreground-muted" numberOfLines={1}>
              {lead.title}
            </Text>
            <SymbolView
              name="chevron.right"
              size={11}
              tintColorClassName="accent-foreground-muted"
            />
          </Pressable>
        )}
        {until !== null && requestId !== undefined ? (
          <SnoozedUntil
            thread={card.thread}
            requestId={requestId}
            until={until}
            told={entry.told}
          />
        ) : since === null ? null : (
          <WaitingSince since={since} />
        )}
      </View>
      <View className="overflow-hidden rounded-[20px] border-continuous border border-border bg-card">
        {approval === null ? (
          <View className="px-3 pb-3" style={{ maxHeight }}>
            <LeadCardView
              card={card}
              onShowPlace={showPlace}
              onAnswerManually={(questionId) => answerManually(entry, questionId)}
            />
          </View>
        ) : (
          <ChildApproval
            entry={{ thread: card.thread, title: card.title, approval }}
            heading={
              <ApprovalHeading
                entry={{ thread: card.thread, title: card.title, approval }}
                onPress={showPlace}
              />
            }
          />
        )}
      </View>
    </View>
  );
}

/** What the user put away, folded to its count, below what waits now. */
function Snoozed() {
  const m = useMessages();
  const count = useAtomValue(leadThreads.snoozedCountAtom);
  const entries = useAtomValue(leadThreads.snoozedAtom);
  const [shown, setShown] = useAtom(snoozedShownAtom);
  if (count === 0) return null;
  return (
    <View testID="snoozed-area" className="gap-4">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: shown }}
        className="min-h-11 flex-row items-center gap-2 px-1 active:opacity-70"
        onPress={() => setShown(!shown)}
      >
        <SymbolView name="clock" size={13} tintColorClassName="accent-foreground-muted" />
        <Text className="min-w-0 flex-1 text-sm text-foreground-muted">
          {m(snoozedLabel(count))}
        </Text>
        <SymbolView
          name={shown ? "chevron.down" : "chevron.right"}
          size={11}
          tintColorClassName="accent-foreground-muted"
        />
      </Pressable>
      {shown ? entries.map((entry) => <Entry key={entry.key} entry={entry} />) : null}
    </View>
  );
}

const PAUSED = Atom.make(null);

/** What waits for the user and what is going on, across all leads and machines. */
export function NeedsYouScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { entries, loading } = useAtomValue(leadThreads.needsYouAtom);
  const isFocused = useIsFocused();
  useAtomMount(leadFamiliesAtom);
  // Under a thread opened from here nothing is worked out, and what was shown keeps the place.
  const live = useAtomValue(isFocused ? overviewAtom : PAUSED);
  const [overview, setOverview] = useState(live);
  if (live !== null && live !== overview) setOverview(live);
  const nothingElse =
    useAtomValue(leadThreads.needsYouButtonAtom) === null && !overview?.groups.length;
  const loads = loading || overview?.connecting;
  const { openThread } = useOpenFromList();
  const late = useAtomValue(cardAnswersAtom, lateOf);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends an answer started from the list once the user is back on it
  useEffect(() => {
    if (isFocused) cardAnswers.leaveListed();
  }, [isFocused]);
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt`Overview`}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      {/* The empty state scrolls too: only a scroll view makes room for the bar on iOS. */}
      <ScreenScrollView
        automaticallyAdjustKeyboardInsets
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-4 px-4 pt-3"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        <LateAnswers answers={late} />
        {entries.length > 0 ? (
          <View className="gap-4">
            <OverviewHeading label={gt`Needs you`} />
            {entries.map((entry) => (
              <Entry key={entry.key} entry={entry} />
            ))}
            {loading ? (
              <Text className="px-1 text-sm text-foreground-muted">{gt`Loading…`}</Text>
            ) : null}
          </View>
        ) : loading || nothingElse ? (
          <EmptyState
            variant="plain"
            title={loads ? gt`Loading…` : gt`Nothing is going on right now.`}
            detail={
              loads ? gt`One moment.` : gt`Questions and approvals from your threads show up here.`
            }
          />
        ) : null}
        <Snoozed />
        {overview?.groups.map((group) => (
          <OverviewGroup key={String(group.label)} group={group} onOpen={openThread} />
        ))}
      </ScreenScrollView>
    </View>
  );
}
