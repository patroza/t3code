import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { Text } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { leadThreads } from "../../state/leadThreads.ts";
import { useTheme } from "../../ui/theme.ts";

/** Says why a lead stands still when its held queue shows nothing. The composer has Resume. */
export function LeadUpdatesHeld(props: { readonly threadRef: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  if (!useAtomValue(leadThreads.updatesHeldAtom(props.threadRef))) return null;
  return (
    <Text
      fontSize={12}
      color={theme.muted}
      layout={{ paddingLeft: 4, paddingTop: 10, paddingBottom: 10 }}
    >
      {m(msg("Updates from threads are on hold"))}
    </Text>
  );
}
