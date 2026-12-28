import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { useMessages } from "gt-react-native";
import { Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { leadThreads } from "../../state/leadThreads";

/** The way to NeedsYouScreen, first in the row above the thread list while something waits. */
export function NeedsYouChip({ count }: { readonly count: number }) {
  const m = useMessages();
  const navigation = useNavigation();
  const label = m(useAtomValue(leadThreads.needsYouLabelAtom));
  return (
    <Pressable
      testID="needs-you"
      accessibilityRole="button"
      accessibilityLabel={label}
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
