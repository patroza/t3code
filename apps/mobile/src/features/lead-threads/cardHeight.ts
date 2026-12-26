import { Platform, useWindowDimensions } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { type DerivedValue, useDerivedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

const MIN_HEIGHT = 160;
/** The gap to the composer, and room for the working pill or the round scroll button above. */
const DOCK_GAP = 60;
/** A question of four lines with three described options. More than that leaves the conversation in view. */
const USUAL_HEIGHT = 540;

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
  return Math.max(MIN_HEIGHT, Math.min(room, Math.max(USUAL_HEIGHT, input.screenHeight * 0.6)));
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

/**
 * ThreadDetailScreen's hook: how far the floating pill and scroll button rise. However tall the
 * panels under them are, they stop below the header.
 */
export function useLiftBelowHeader(
  lift: DerivedValue<number>,
  input: {
    readonly screenHeight: number;
    readonly headerHeight: number;
    readonly controlHeight: number;
    readonly panelsHeight: { readonly value: number };
    readonly keyboardTranslation: { readonly value: number } | null;
  },
): DerivedValue<number> {
  const { screenHeight, headerHeight, controlHeight, panelsHeight, keyboardTranslation } = input;
  return useDerivedValue(() =>
    Math.min(
      lift.value,
      screenHeight +
        (keyboardTranslation?.value ?? 0) -
        headerHeight -
        controlHeight -
        panelsHeight.value,
    ),
  );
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
