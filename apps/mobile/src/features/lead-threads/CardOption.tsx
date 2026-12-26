import type { ReactNode } from "react";
import { Pressable, type TextStyle, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import type { NativeMarkdownTextStyle } from "../../native/SelectableMarkdownText";

// Given to Pressable, it turns a long press, which selects text, into no press at all.
const keepSelection = () => {};

/** An option's description: the message renderer's text at footnote size. */
export const cardDescriptionStyle = (style: NativeMarkdownTextStyle): NativeMarkdownTextStyle => ({
  ...style,
  fontSize: 14,
  lineHeight: 20,
});

/** One answer on a question card. A tap chooses it, a long press selects its text. */
export function CardOption(props: {
  readonly label: string;
  readonly labelStyle?: TextStyle;
  /** Plain text for screen readers. `children` shows it. */
  readonly description: string | undefined;
  readonly multiSelect: boolean;
  readonly selected: boolean;
  readonly disabled: boolean;
  /** Tighter, for a card that shares the screen with a conversation. */
  readonly dense?: boolean;
  readonly onPress: () => void;
  readonly children?: ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole={props.multiSelect ? "checkbox" : "radio"}
      accessibilityLabel={[props.label, props.description].filter(Boolean).join(", ")}
      accessibilityState={{ checked: props.selected, disabled: props.disabled }}
      disabled={props.disabled}
      className={cn(
        "flex-row items-center gap-3 px-4 active:bg-subtle",
        props.dense ? "min-h-12 py-2" : "min-h-14 py-3",
        props.disabled && "opacity-45",
      )}
      onPress={props.onPress}
      onLongPress={keepSelection}
    >
      <View className="min-w-0 flex-1 gap-0.5">
        <Text selectable textRole="body" style={props.labelStyle}>
          {props.label}
        </Text>
        {props.children ? <View className="opacity-75">{props.children}</View> : null}
      </View>
      <View className="size-6 items-center justify-center">
        {props.selected ? (
          <SymbolView
            name="checkmark"
            size={18}
            tintColorClassName="accent-primary-text"
            type="monochrome"
            weight="semibold"
          />
        ) : null}
      </View>
    </Pressable>
  );
}
