import { threadMoveNotes } from "@t3tools/client-runtime/state/thread-move";
import type { ThreadMoveLeaves } from "@t3tools/contracts/threadMoveFork";
import { useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";

/** Fork: what a move leaves here, before it starts. */
export function ThreadMoveNotes({ leaves }: { readonly leaves: ThreadMoveLeaves | undefined }) {
  const m = useMessages();
  const notes = threadMoveNotes(leaves);
  if (notes === null) return null;
  return (
    <View className="gap-1 pb-2" testID="thread-move-notes">
      {notes.stays.length === 0 ? null : (
        <Text className="text-xs font-t3-bold text-foreground">{m(notes.title)}</Text>
      )}
      {notes.stays.map((line) => (
        <Text key={m(line)} className="text-xs text-foreground-muted">
          {`\u2022 ${m(line)}`}
        </Text>
      ))}
      <Text className="text-xs text-foreground-muted">{m(notes.id)}</Text>
    </View>
  );
}
