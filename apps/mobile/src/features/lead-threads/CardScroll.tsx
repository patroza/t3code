import { type ReactNode, useRef, useState } from "react";
import { ScrollView, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";

/** A few points of rounding or bottom padding are not worth scrolling for. */
const SLACK = 8;

/**
 * The part of a card that gives way when the card is too tall, so what answers it stays in view
 * below. A line and an arrow show that there is more.
 */
export function CardScroll(props: { readonly children: ReactNode }) {
  const sizes = useRef({ view: 0, content: 0, offset: 0 });
  const [more, setMore] = useState(false);
  const measure = (change: Partial<(typeof sizes)["current"]>) => {
    const { view, content, offset } = Object.assign(sizes.current, change);
    setMore(view > 0 && content - view - offset > SLACK);
  };
  return (
    <View className="min-h-0 shrink">
      <ScrollView
        testID="card-scroll"
        bounces={false}
        contentContainerClassName="gap-2 pb-1"
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
        onContentSizeChange={(_width, content) => measure({ content })}
        onLayout={(event) => measure({ view: event.nativeEvent.layout.height })}
        onScroll={(event) => measure({ offset: event.nativeEvent.contentOffset.y })}
        scrollEventThrottle={32}
        style={{ flexGrow: 0, flexShrink: 1 }}
      >
        {props.children}
      </ScrollView>
      {more ? (
        <View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className="absolute inset-x-0 bottom-0 items-center border-b border-border"
        >
          <View className="mb-1 size-6 items-center justify-center rounded-full border border-border bg-card">
            <SymbolView
              name="chevron.down"
              size={11}
              tintColorClassName="accent-foreground-muted"
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}
