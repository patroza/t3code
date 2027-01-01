import { View } from "nitro-ui-renderer";

import { type ChipButton, MenuChips } from "../../ui/MenuChips.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";

/**
 * HomeScreen's hook on iOS while there are no threads, so no list that holds the button row. It
 * lies over the empty state, below the translucent navigation bar. The top inset is read here,
 * because it changes on every frame while that bar moves.
 */
export function EmptyListShortcuts(props: { readonly chips: ReadonlyArray<ChipButton> }) {
  const insets = useSafeArea("top", "left", "right");
  return (
    <View
      layout={{ position: "absolute", top: insets.top, left: insets.left, right: insets.right }}
    >
      <MenuChips groups={props.chips} inset={20} />
    </View>
  );
}
