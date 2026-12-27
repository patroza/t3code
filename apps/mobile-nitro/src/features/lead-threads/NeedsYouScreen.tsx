import { useAtomValue } from "@effect/atom-react";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { type NeedsYouEntry, waitingSinceLabel } from "@t3tools/client-runtime/state/lead-threads";
import { formatMessageTimestamp } from "@t3tools/shared/messageTimestamp";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { leadThreads } from "../../state/leadThreads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ChildApproval } from "../thread/ChildThreadApprovals.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { ShowPlaceButton, useOpenQuestion } from "./CardFold.tsx";
import { LeadCardView, useOpenThread } from "./LeadThreadDock.tsx";

function WaitingSince(props: { readonly since: string }) {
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
  const { lead, card, approval, since } = props.entry;
  // An approval's card names its thread without a way there, so without a lead this row is it.
  const target = lead ?? (approval === null ? null : { ref: card.thread, title: card.title });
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
        {target === null ? (
          <View layout={{ flex: 1 }} />
        ) : (
          <Pressable
            accessibilityTitle={[
              m(msg`Open ${{ title: target.title }}`),
              ...(since === null ? [] : [m(waitingSinceLabel(formatMessageTimestamp(since)))]),
            ].join(", ")}
            onPress={lead === null ? showPlace : () => openThread(lead.ref, lead.title)}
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
              {target.title}
            </Text>
            <Icon name="chevron.right" size={11} color={theme.iconMuted} />
          </Pressable>
        )}
        {since === null ? null : <WaitingSince since={since} />}
      </View>
      {approval === null ? (
        <LeadCardView card={card} onShowPlace={showPlace} onOpenThread={showPlace} />
      ) : (
        <>
          <ChildApproval entry={{ thread: card.thread, title: card.title, approval }} />
          <View layout={{ flexDirection: "row", justifyContent: "flex-end", paddingRight: 4 }}>
            <ShowPlaceButton onPress={showPlace} />
          </View>
        </>
      )}
    </View>
  );
}

/** Everything that waits for the user, across all leads and connected machines. */
export function NeedsYouScreen() {
  const theme = useTheme();
  const m = useMessages();
  const { entries, loading } = useAtomValue(leadThreads.needsYouAtom);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Needs you")) }} />
      {/* Lazy, because the cards have text fields. */}
      <ScrollPage lazy gap={16} paddingHorizontal={16} paddingTop={8} paddingBottom={24}>
        {entries.length === 0 ? (
          <Text
            key="empty"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24 }}
          >
            {loading ? m(msg("Loading…")) : m(msg("Nothing is waiting for you."))}
          </Text>
        ) : null}
        {entries.map((entry) => (
          <Entry key={entry.key} entry={entry} />
        ))}
      </ScrollPage>
    </View>
  );
}
