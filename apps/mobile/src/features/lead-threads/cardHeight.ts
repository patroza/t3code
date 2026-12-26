import { Platform, useWindowDimensions } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { type DerivedValue, useDerivedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

const MIN_HEIGHT = 160;
/** The gap to the composer, and room for one small row above it, such as the working pill. */
const DOCK_GAP = 60;

export function leadDockMaxHeight(input: {
  readonly screenHeight: number;
  readonly keyboardHeight: number;
  readonly headerHeight: number;
  /** The composer with the inset below it. */
  readonly composerHeight: number;
}): number {
  "worklet";
  const room =
    input.screenHeight -
    Math.max(0, input.keyboardHeight) -
    input.headerHeight -
    input.composerHeight -
    DOCK_GAP;
  // On a tablet a long card still leaves some of the conversation in view.
  return Math.max(MIN_HEIGHT, Math.min(room, Math.max(560, input.screenHeight * 0.75)));
}

/** ThreadDetailScreen's hook: all the room between its header and its composer. */
export function useLeadDockMaxHeight(input: {
  readonly screenHeight: number;
  readonly headerHeight: number;
  readonly composerHeight: number;
  /** Null while the composer does not follow the keyboard. */
  readonly keyboardTranslation: { readonly value: number } | null;
  /** The limit of upstream's own question card, which also bounds Android's panels. */
  readonly panelMaxHeight: DerivedValue<number>;
}): DerivedValue<number> {
  const { screenHeight, headerHeight, composerHeight, keyboardTranslation, panelMaxHeight } = input;
  return useDerivedValue(() => {
    const height = leadDockMaxHeight({
      screenHeight,
      headerHeight,
      composerHeight,
      keyboardHeight: keyboardTranslation === null ? 0 : -keyboardTranslation.value,
    });
    return Platform.OS === "android" ? Math.min(height, panelMaxHeight.value) : height;
  });
}

// The app bar, the row that names the lead, and the list's padding.
const LIST_CHROME = 44 + 44 + 24;

/** In the list of everything that waits, a card is never taller than what is in view. */
export function useListCardMaxHeight(): number {
  const { height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const keyboardHeight = useKeyboardState((keyboard) => (keyboard.isVisible ? keyboard.height : 0));
  return Math.max(
    MIN_HEIGHT,
    height - insets.top - Math.max(insets.bottom, keyboardHeight) - LIST_CHROME,
  );
}
