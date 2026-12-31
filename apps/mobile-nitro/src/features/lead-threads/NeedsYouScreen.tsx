import { useAtom, useAtomValue } from "@effect/atom-react";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { cardAnswersAtom, lateOf } from "@t3tools/client-runtime/state/card-answer-state";
import { type NeedsYouEntry, waitingSinceLabel } from "@t3tools/client-runtime/state/lead-threads";
import { isOverviewEmpty } from "@t3tools/client-runtime/state/lead-row";
import { snoozedShownAtom } from "@t3tools/client-runtime/state/question-snooze";
import { formatMessageTimestamp } from "@t3tools/shared/messageTimestamp";
import { msg } from "gt-i18n";
import { useIsFocused } from "../../lib/screenState.ts";
import { useEffect } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { cardAnswers } from "../../state/cardAnswers.ts";
import { leadThreads, overviewAtom } from "../../state/leadThreads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ChildApproval } from "../thread/ChildThreadApprovals.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { ApprovalHeading } from "./ApprovalHeading.tsx";
import { answerManually, useOpenQuestion } from "./CardFold.tsx";
import { LateAnswer } from "./LateAnswers.tsx";
import { LeadCardView, useOpenThread } from "./LeadThreadDock.tsx";
import { OverviewGroups, OverviewHeading } from "./Overview.tsx";
import { SnoozedRow, SnoozedUntil } from "./SnoozeQuestion.tsx";

/** How long ago, beside a row. */
export function WaitingSince(props: { readonly since: string }) {
  const theme = useTheme();
  const m = useMessages();
  const nowMs = useNowMinuteMs();
  return (
    <Text fontSize={12} color={theme.muted} numberOfLines={1} layout={{ flexShrink: 0 }}>
      {formatCompactRelativeTime(props.since, m, nowMs)}
    </Text>
  );
}

function Entry(props: { readonly entry: NeedsYouEntry }) {
  const theme = useTheme();
  const m = useMessages();
  const openThread = useOpenThread();
  const showPlace = useOpenQuestion(props.entry, openThread);
  const { lead, card, approval, since, until, told } = props.entry;
  const requestId = (approval ?? card.question)?.requestId;
  return (
    <View>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 4,
          paddingRight: 4,
        }}
      >
        {lead === null ? (
          <View layout={{ flex: 1 }} />
        ) : (
          <Pressable
            accessibilityTitle={[
              m(msg`Open ${{ title: lead.title }}`),
              ...(since === null ? [] : [m(waitingSinceLabel(formatMessageTimestamp(since)))]),
            ].join(", ")}
            onPress={() => openThread(lead.ref, lead.title)}
            layout={{
              flex: 1,
              minHeight: 44,
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
            }}
          >
            <Icon name="point.3.connected.trianglepath.dotted" size={13} color={theme.muted} />
            <Text fontSize={12} color={theme.muted} numberOfLines={1} layout={{ flexShrink: 1 }}>
              {lead.title}
            </Text>
            <Icon name="chevron.right" size={11} color={theme.iconMuted} />
          </Pressable>
        )}
        {until !== null && requestId !== undefined ? (
          <SnoozedUntil thread={card.thread} requestId={requestId} until={until} told={told} />
        ) : since === null ? null : (
          <WaitingSince since={since} />
        )}
      </View>
      {approval === null ? (
        <LeadCardView
          card={card}
          onShowPlace={showPlace}
          onAnswerManually={(questionId) =>
            answerManually(props.entry, questionId, openThread, showPlace)
          }
        />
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
  );
}

/** What waits for the user and what is going on, across all leads and machines. */
export function NeedsYouScreen() {
  const theme = useTheme();
  const m = useMessages();
  const { entries, loading } = useAtomValue(leadThreads.needsYouAtom);
  const overview = useAtomValue(overviewAtom);
  const nothingElse = useAtomValue(leadThreads.needsYouButtonAtom) === null;
  const openThread = useOpenThread();
  const late = useAtomValue(cardAnswersAtom, lateOf);
  const snoozedCount = useAtomValue(leadThreads.snoozedCountAtom);
  const snoozed = useAtomValue(leadThreads.snoozedAtom);
  const [snoozedShown, setSnoozedShown] = useAtom(snoozedShownAtom);
  const isFocused = useIsFocused();
  useEffect(() => {
    if (isFocused) cardAnswers.leaveListed();
  }, [isFocused]);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Overview")) }} />
      {/* Lazy, because the cards have text fields. */}
      <ScrollPage lazy gap={16} paddingHorizontal={16} paddingTop={8} paddingBottom={24}>
        {late.map((answer) => (
          <LateAnswer key={answer.messageId} answer={answer} />
        ))}
        {entries.length > 0 ? (
          <OverviewHeading key="needs-you" label={m(msg("Needs you"))} />
        ) : loading || (nothingElse && isOverviewEmpty(overview)) ? (
          <Text
            key="empty"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24 }}
          >
            {loading || overview.loading
              ? m(msg("Loading…"))
              : m(msg("Nothing is going on right now."))}
          </Text>
        ) : null}
        {entries.map((entry) => (
          <Entry key={entry.key} entry={entry} />
        ))}
        {snoozedCount === 0 ? null : (
          <SnoozedRow
            key="snoozed"
            count={snoozedCount}
            icon={snoozedShown ? "chevron.down" : "chevron.right"}
            onPress={() => setSnoozedShown(!snoozedShown)}
          />
        )}
        {snoozedShown ? snoozed.map((entry) => <Entry key={entry.key} entry={entry} />) : null}
        <OverviewGroups key="overview" overview={overview} onOpen={openThread} />
      </ScrollPage>
    </View>
  );
}
