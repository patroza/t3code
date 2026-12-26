import { useAtomValue } from "@effect/atom-react";
import {
  LEAD_STARTS_FRESH_LATER,
  type LeadBriefView,
  leadBriefView,
} from "@t3tools/client-runtime/state/lead-threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { leadThreads } from "../../state/leadThreads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

function Brief({ view }: { readonly view: LeadBriefView }) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <View layout={{ gap: 12, paddingLeft: 4, paddingRight: 4, paddingBottom: 12 }}>
      {view.sections.map(({ label, items }) => (
        <View key={m(label)} layout={{ gap: 4 }}>
          <Text fontSize={12} color={theme.muted}>
            {m(label)}
          </Text>
          {items.map(({ key, text, about }) => (
            <View key={key}>
              <Text fontSize={14} color={theme.foreground}>
                {text}
              </Text>
              {about === null ? null : (
                <Text fontSize={12} color={theme.muted}>
                  {about}
                </Text>
              )}
            </View>
          ))}
        </View>
      ))}
      <Text fontSize={12} color={theme.muted}>
        {view.footer.map((line) => m(line)).join(" · ")}
      </Text>
    </View>
  );
}

/** What the lead carries over when it continues with a fresh context. Absent until it has. */
export function LeadBrief({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const theme = useTheme();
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
      <Text fontSize={12} color={theme.muted} layout={{ paddingLeft: 4, paddingTop: 8 }}>
        {m(LEAD_STARTS_FRESH_LATER)}
      </Text>
    ) : null;
  }
  return (
    <View>
      <Pressable
        accessibilityTitle={m(msg("Brief"))}
        onPress={() => setShown(!shown)}
        layout={{
          minHeight: 44,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingLeft: 4,
          paddingRight: 4,
        }}
      >
        <Text fontSize={12} color={theme.muted} layout={{ flex: 1 }}>
          {m(msg("Brief"))}
        </Text>
        <Icon name={shown ? "chevron.down" : "chevron.right"} size={11} color={theme.iconMuted} />
      </Pressable>
      {shown ? <Brief view={view} /> : null}
    </View>
  );
}
