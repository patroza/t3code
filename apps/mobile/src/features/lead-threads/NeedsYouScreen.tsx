import { useAtomValue } from "@effect/atom-react";
import { type NeedsYouEntry, waitingSinceLabel } from "@t3tools/client-runtime/state/lead-threads";
import { useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { leadThreads } from "../../state/leadThreads";
import { ChildApproval } from "../threads/ChildThreadApprovals";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import { ShowPlaceButton, useOpenFromList } from "./CardFold";
import { useListCardMaxHeight } from "./cardHeight";
import { LeadCardView } from "./LeadThreadDock";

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
  const { openThread, openQuestion } = useOpenFromList();
  const maxHeight = useListCardMaxHeight();
  const showPlace = () => openQuestion(entry);
  const { lead, card, approval, since } = entry;
  // An approval's card names its thread without a way there, so without a lead this row is it.
  const target = lead ?? (approval === null ? null : { ref: card.thread, title: card.title });
  return (
    <View>
      <View className="flex-row items-center px-1">
        {target === null ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Open ${{ title: target.title }}`}
            className="min-h-11 min-w-0 shrink flex-row items-center gap-2 active:opacity-70"
            onPress={lead === null ? showPlace : () => openThread(lead.ref)}
          >
            <SymbolView
              name="point.3.connected.trianglepath.dotted"
              size={13}
              tintColorClassName="accent-foreground-muted"
            />
            <Text className="min-w-0 shrink text-xs text-foreground-muted" numberOfLines={1}>
              {target.title}
            </Text>
            <SymbolView
              name="chevron.right"
              size={11}
              tintColorClassName="accent-foreground-muted"
            />
          </Pressable>
        )}
        {since === null ? null : <WaitingSince since={since} />}
      </View>
      <View className="overflow-hidden rounded-[20px] border-continuous border border-border bg-card">
        {approval === null ? (
          <View className="px-3 pb-3" style={{ maxHeight }}>
            <LeadCardView card={card} onShowPlace={showPlace} onOpenThread={showPlace} />
          </View>
        ) : (
          <>
            <ChildApproval entry={{ thread: card.thread, title: card.title, approval }} />
            <View className="flex-row justify-end px-3.5 pb-1">
              <ShowPlaceButton title={card.title} onPress={showPlace} />
            </View>
          </>
        )}
      </View>
    </View>
  );
}

/** Everything that waits for the user, across all leads and connected machines. */
export function NeedsYouScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { entries, loading } = useAtomValue(leadThreads.needsYouAtom);
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt`Needs you`}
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
        {entries.length === 0 ? (
          <EmptyState
            variant="plain"
            title={loading ? gt`Loading…` : gt`Nothing is waiting for you.`}
            detail={
              loading
                ? gt`One moment.`
                : gt`Questions and approvals from your threads show up here.`
            }
          />
        ) : (
          entries.map((entry) => <Entry key={entry.key} entry={entry} />)
        )}
      </ScreenScrollView>
    </View>
  );
}
