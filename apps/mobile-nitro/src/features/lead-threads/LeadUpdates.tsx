import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { leadFreshStartLabel, leadUpdatesLabel } from "@t3tools/client-runtime/state/lead-threads";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { formatMessageTimestamp } from "@t3tools/shared/messageTimestamp";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import { leadThreads } from "../../state/leadThreads.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";

const BUTTON_LAYOUT = {
  minHeight: 44,
  justifyContent: "center",
  paddingLeft: 12,
  paddingRight: 12,
} as const;

function LeadFreshStartLine(props: { readonly threadRef: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  const shown = useAtomValue(leadThreads.freshStartAtom(props.threadRef));
  if (shown === null) return null;
  return (
    <View layout={{ minHeight: 44, justifyContent: "center", paddingLeft: 4 }}>
      <Text fontSize={12} color={theme.muted} numberOfLines={2}>
        {m(leadFreshStartLabel(shown, (at) => formatMessageTimestamp(new Date(at).toISOString())))}
      </Text>
    </View>
  );
}

/**
 * Says so when the lead starts fresh, or when updates its view leaves out do not reach it. On hold,
 * the composer has Resume.
 */
export function LeadUpdates(props: { readonly threadRef: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  const { threadRef } = props;
  const updates = useAtomValue(leadThreads.updatesAtom(threadRef));
  const setWorkShown = useAtomSet(leadThreads.workShownAtom(threadRef));
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  if (updates === null) return <LeadFreshStartLine threadRef={threadRef} />;
  const deliver = async () => {
    const result = await leadThreads.deliverUpdates(appAtomRegistry, threadRef, randomUUID);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    void showAlert(
      m(msg("Could not send queued message")),
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")),
    );
  };
  return (
    <View layout={{ minHeight: 44, flexDirection: "row", alignItems: "center", paddingLeft: 4 }}>
      <Text fontSize={12} color={theme.muted} numberOfLines={2} layout={{ flex: 1 }}>
        {m(leadUpdatesLabel(updates, (at) => formatMessageTimestamp(new Date(at).toISOString())))}
      </Text>
      {updates.kind === "stuck" ? (
        <Pressable
          accessibilityTitle={m(msg("Show"))}
          onPress={() => setWorkShown(true)}
          layout={BUTTON_LAYOUT}
        >
          <Text fontSize={14} color={theme.foreground}>
            {m(msg("Show"))}
          </Text>
        </Pressable>
      ) : null}
      {updates.kind === "stuck" && updates.canDeliver && canOperate ? (
        <Pressable
          accessibilityTitle={m(msg("Send now"))}
          onPress={() => void deliver()}
          layout={BUTTON_LAYOUT}
        >
          <Text fontSize={14} color={theme.foreground}>
            {m(msg("Send now"))}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
