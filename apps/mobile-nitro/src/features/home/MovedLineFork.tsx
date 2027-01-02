/** Fork: where the copy that a move left behind went, in place of its machine's name. */
import type { Msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";

export { isMachineName, namesMachine } from "@t3tools/client-runtime/state/family-move";

const LINE_LAYOUT = { flexDirection: "row", alignItems: "center", gap: 4 } as const;
const TEXT_LAYOUT = { flexShrink: 1 } as const;

export function MovedLine({
  label,
  color,
}: {
  readonly label: Msg | string;
  readonly color: string;
}) {
  const m = useMessages();
  return (
    <View layout={LINE_LAYOUT}>
      <Icon name="arrow.right" size={13} color={color} />
      <Text
        fontSize={13}
        color={color}
        numberOfLines={1}
        iosRenderer="core-text"
        ellipsizeMode="tail"
        layout={TEXT_LAYOUT}
      >
        {m(label)}
      </Text>
    </View>
  );
}
