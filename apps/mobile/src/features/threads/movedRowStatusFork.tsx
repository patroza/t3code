/** Fork: the thread row's word for the copy that a move to another machine left behind. */
import { movedStatusLabel } from "@t3tools/client-runtime/state/family-move";
import { type Msg, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { cn } from "../../lib/cn";

export { isMachineName, namesMachine } from "@t3tools/client-runtime/state/family-move";

export const movedRowStatus = (...row: Parameters<typeof movedStatusLabel>) => {
  const label = movedStatusLabel(...row);
  return label === null
    ? null
    : {
        label,
        icon: "arrow.right" as const,
        // A long machine name ends in dots and leaves the title its room.
        className: "max-w-40 text-foreground-muted",
        iconTintClassName: "accent-foreground-muted",
      };
};

/** ThreadRowLines' hook: where the copy went, in place of its machine's name. */
export function MovedLine(props: {
  readonly label: Msg | string;
  readonly metrics: { readonly machineIconSize: number };
  readonly tone: { readonly text: string; readonly icon: string };
}) {
  const m = useMessages();
  return (
    <View testID="moved-line" className="min-w-0 flex-row items-center gap-1">
      <SymbolView
        name="arrow.right"
        size={props.metrics.machineIconSize}
        tintColorClassName={props.tone.icon}
      />
      <Text className={cn("shrink text-xs", props.tone.text)} numberOfLines={1}>
        {m(props.label)}
      </Text>
    </View>
  );
}
