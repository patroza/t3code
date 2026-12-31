import { useAtomValue } from "@effect/atom-react";
import { overviewLabel } from "@t3tools/client-runtime/state/lead-threads";
import { useNavigation } from "@react-navigation/native";
import { useMessages } from "gt-react-native";
import { Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { leadThreads } from "../../state/leadThreads";

/** The way to the overview, first in the row above the thread list, with how much waits for the user. */
export function NeedsYouChip() {
  const m = useMessages();
  const navigation = useNavigation();
  const count = useAtomValue(leadThreads.needsYouButtonAtom);
  const onlySnoozed = useAtomValue(leadThreads.onlySnoozedCountAtom);
  return (
    <Pressable
      testID="needs-you"
      accessibilityRole="button"
      accessibilityLabel={overviewLabel(count, onlySnoozed, m)}
      className="h-11 min-w-11 flex-row items-center justify-center gap-1.5 rounded-2xl bg-subtle px-3 active:opacity-70"
      onPress={() => navigation.navigate("NeedsYou")}
    >
      <SymbolView
        name={
          count === null ? "list.bullet.indent" : count === 0 ? "clock" : "questionmark.circle.fill"
        }
        size={20}
        tintColorClassName={count ? "accent-warning-foreground" : "accent-foreground-muted"}
      />
      {count ? (
        <Text className="font-t3-bold text-base text-foreground">{count}</Text>
      ) : onlySnoozed > 0 ? (
        <Text className="font-t3-bold text-base text-foreground-muted">{onlySnoozed}</Text>
      ) : null}
    </Pressable>
  );
}
