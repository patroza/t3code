import { useAtomValue } from "@effect/atom-react";
import {
  LEAD_STARTS_FRESH_LATER,
  type LeadBriefView,
  leadBriefView,
} from "@t3tools/client-runtime/state/lead-threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { leadThreads } from "../../state/leadThreads";

function Brief({ view }: { readonly view: LeadBriefView }) {
  const m = useMessages();
  return (
    <View testID="lead-brief" className="gap-3 px-1 pb-3">
      {view.sections.map(({ label, items }) => (
        <View key={m(label)} className="gap-1">
          <Text className="text-xs text-foreground-muted">{m(label)}</Text>
          {items.map(({ key, text, about }) => (
            <View key={key}>
              <Text textRole="footnote" selectable>
                {text}
              </Text>
              {about === null ? null : (
                <Text className="text-xs text-foreground-muted">{about}</Text>
              )}
            </View>
          ))}
        </View>
      ))}
      <Text className="text-xs text-foreground-muted">
        {view.footer.map((line) => m(line)).join(" · ")}
      </Text>
    </View>
  );
}

/** What the lead carries over when it continues with a fresh context. Absent until it has. */
export function LeadBrief({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const [shown, setShown] = useState(false);
  const view = leadBriefView(
    useAtomValue(
      leadThreads.briefAtom({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId },
      }),
    ),
  );
  const startsLater = useAtomValue(leadThreads.startsFreshLaterAtom(threadRef));
  if (view === null) {
    return startsLater ? (
      <Text className="px-1 py-2 text-xs text-foreground-muted">{m(LEAD_STARTS_FRESH_LATER)}</Text>
    ) : null;
  }
  return (
    <View>
      <Pressable
        testID="lead-brief-toggle"
        accessibilityRole="button"
        accessibilityState={{ expanded: shown }}
        className="min-h-11 flex-row items-center gap-1.5 px-1 active:opacity-70"
        onPress={() => setShown(!shown)}
      >
        <Text className="flex-1 text-xs text-foreground-muted">
          <T>Brief</T>
        </Text>
        <SymbolView
          name={shown ? "chevron.down" : "chevron.right"}
          size={11}
          tintColorClassName="accent-foreground-muted"
        />
      </Pressable>
      {shown ? <Brief view={view} /> : null}
    </View>
  );
}
