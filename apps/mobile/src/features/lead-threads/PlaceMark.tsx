import { useAtomValue } from "@effect/atom-react";
import { PLACE_MARK_MS, placeMarkAtom } from "@t3tools/client-runtime/state/question-place";
import { threadFeedEntryMatchesSource } from "@t3tools/client-runtime/work-log/thread-feed";
import { useEffect } from "react";
import { View } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";

// Apart from CardFold, whose lead state would load the whole connection into every ThreadFeed.
function Mark() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- takes the mark off again a moment after its row is on screen
  useEffect(() => {
    const timer = setTimeout(() => appAtomRegistry.set(placeMarkAtom, null), PLACE_MARK_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <View
      testID="place-mark"
      pointerEvents="none"
      className="absolute inset-0 rounded-xl bg-primary opacity-10"
    />
  );
}

/** ThreadFeed's hook in every row: tints the message a question's place was found at, for a moment. */
export function PlaceMark({
  row,
}: {
  readonly row: Parameters<typeof threadFeedEntryMatchesSource>[0];
}) {
  const marked = useAtomValue(
    placeMarkAtom,
    (id) => id !== null && threadFeedEntryMatchesSource(row, id),
  );
  return marked ? <Mark /> : null;
}
