import { needsYouLabel } from "@t3tools/client-runtime/state/lead-threads";
import { useNavigation } from "@react-navigation/native";
import { useMessages } from "gt-react-native";
import { Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";

/** The way to NeedsYouScreen, first in the row above the thread list while something waits. */
export function NeedsYouChip({ count }: { readonly count: number }) {
  const m = useMessages();
  const navigation = useNavigation();
  return (
    <Pressable
      testID="needs-you"
      accessibilityRole="button"
      accessibilityLabel={m(needsYouLabel(count))}
      className="h-11 min-w-11 flex-row items-center justify-center gap-1.5 rounded-2xl bg-subtle px-3 active:opacity-70"
      onPress={() => navigation.navigate("NeedsYou")}
    >
      <SymbolView
        name={count === 0 ? "clock" : "questionmark.circle.fill"}
        size={20}
        tintColorClassName={count === 0 ? "accent-foreground-muted" : "accent-warning-foreground"}
      />
      {count === 0 ? null : <Text className="font-t3-bold text-base text-foreground">{count}</Text>}
    </Pressable>
  );
}
