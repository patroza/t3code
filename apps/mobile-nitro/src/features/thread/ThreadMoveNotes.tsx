import { threadMoveNotes } from "@t3tools/client-runtime/state/thread-move";
import type { ThreadMoveLeaves } from "@t3tools/contracts/threadMoveFork";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useTheme } from "../../ui/theme.ts";

/** Fork: what a move leaves here, before it starts. */
export function ThreadMoveNotes({ leaves }: { readonly leaves: ThreadMoveLeaves | undefined }) {
  const theme = useTheme();
  const m = useMessages();
  const notes = threadMoveNotes(leaves);
  if (notes === null) return null;
  return (
    <View layout={{ gap: 4 }}>
      {notes.stays.length === 0 ? null : (
        <Text fontSize={12} fontWeight="bold" color={theme.foreground}>
          {m(notes.title)}
        </Text>
      )}
      {notes.stays.map((line) => (
        <Text key={m(line)} fontSize={12} color={theme.muted}>
          {`\u2022 ${m(line)}`}
        </Text>
      ))}
      <Text fontSize={12} lineHeight={17} color={theme.muted}>
        {m(notes.id)}
      </Text>
    </View>
  );
}
