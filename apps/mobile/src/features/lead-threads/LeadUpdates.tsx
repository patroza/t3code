import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { leadFreshStartLabel, leadUpdatesLabel } from "@t3tools/client-runtime/state/lead-threads";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react-native";
import { useContext } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { leadThreads } from "../../state/leadThreads";
import { useEnvironmentScope } from "../../state/session";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";

function LeadFreshStartLine({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const shown = useAtomValue(leadThreads.freshStartAtom(threadRef));
  const formatTime = useMessageTimeFormatter();
  if (shown === null) return null;
  return (
    <View
      testID="lead-fresh-start"
      className="min-h-11 justify-center border-b border-border px-4 py-2"
    >
      <Text className="text-xs text-foreground-muted">
        {m(leadFreshStartLabel(shown, (at) => formatTime(new Date(at).toISOString())))}
      </Text>
    </View>
  );
}

/**
 * Says so when the lead starts fresh, or when updates its view leaves out do not reach it. On hold,
 * the composer has Resume.
 */
export function LeadUpdates({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const updates = useAtomValue(leadThreads.updatesAtom(threadRef));
  const setWorkShown = useAtomSet(leadThreads.workShownAtom(threadRef));
  const formatTime = useMessageTimeFormatter();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  if (updates === null) return <LeadFreshStartLine threadRef={threadRef} />;
  const deliver = async () => {
    const result = await leadThreads.deliverUpdates(registry, threadRef, uuidv4);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Could not send queued message`,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
    );
  };
  return (
    <View
      testID="lead-updates"
      className="min-h-11 flex-row items-center border-b border-border pl-4 pr-1"
    >
      <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={2}>
        {m(leadUpdatesLabel(updates, (at) => formatTime(new Date(at).toISOString())))}
      </Text>
      {updates.kind === "stuck" ? (
        <>
          <Pressable
            accessibilityRole="button"
            className="min-h-11 justify-center px-3 active:opacity-70"
            onPress={() => setWorkShown(true)}
          >
            <Text className="text-sm">
              <T>Show</T>
            </Text>
          </Pressable>
          {updates.canDeliver && canOperate ? (
            <Pressable
              accessibilityRole="button"
              className="min-h-11 justify-center px-3 active:opacity-70"
              onPress={() => void deliver()}
            >
              <Text className="text-sm">
                <T>Send now</T>
              </Text>
            </Pressable>
          ) : null}
        </>
      ) : null}
    </View>
  );
}
