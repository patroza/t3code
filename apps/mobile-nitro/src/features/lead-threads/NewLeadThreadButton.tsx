import { useAtomValue } from "@effect/atom-react";
import { managedRuntimeModeDenial } from "@t3tools/client-runtime/contract-labels";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { leadThreads } from "../../state/leadThreads.ts";
import { defaultNewThreadModel, defaultNewThreadRuntimeMode } from "../../state/newChat.ts";
import { readPreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { composerSettingsAtom } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, dismissKeyboard } from "../../ui/uikit.ts";
import { leadCommandSucceeded } from "./leadThreadMenu.ts";

/**
 * NewChatScreen's hook: starts a lead with the draft's project and model instead of a thread.
 * Hidden while the project's server has lead threads off. What was typed stays in the draft.
 */
export function NewLeadThreadButton(props: {
  readonly project: EnvironmentProject;
  readonly draftId: ThreadId;
  readonly disabled: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const [starting, setStarting] = useState(false);
  const { project } = props;
  const { environmentId } = project;
  const enabled = useAtomValue(leadThreads.enabledAtom(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  if (!enabled || !canOperate) return null;
  const disabled = props.disabled || starting;
  const createLead = async () => {
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
    const picked = appAtomRegistry.get(
      composerSettingsAtom({ environmentId, threadId: props.draftId }),
    );
    const modelSelection =
      picked.modelSelection ??
      defaultNewThreadModel(config, project, readPreferences().lastModelSelection);
    if (modelSelection === null) {
      alert(m(msg("New lead thread")), m(msg("No model is available on this environment.")));
      return;
    }
    const runtimeMode =
      picked.runtimeMode !== undefined &&
      managedRuntimeModeDenial(config?.managedPolicy, picked.runtimeMode) === undefined
        ? picked.runtimeMode
        : defaultNewThreadRuntimeMode(config, project);
    setStarting(true);
    const { ref, result } = await leadThreads.createLead(
      appAtomRegistry,
      {
        environmentId,
        projectId: project.id,
        modelSelection,
        runtimeMode,
        creationSource: "mobile",
      },
      randomUUID,
    );
    setStarting(false);
    if (!leadCommandSucceeded(result, m) || !navigation.isFocused()) return;
    // The stack holds the replace while the draft's editor keeps the keyboard up.
    dismissKeyboard();
    navigation.replace("Thread", { ...ref, title: "", subtitle: "" });
  };
  return (
    <Pressable
      disabled={disabled}
      onPress={() => void createLead()}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        height: 44,
        paddingLeft: 12,
        paddingRight: 12,
      }}
      style={{ opacity: disabled ? 0.45 : 1 }}
    >
      <Icon name="point.3.connected.trianglepath.dotted" size={16} color={theme.iconMuted} />
      <Text
        fontSize={14}
        fontWeight="medium"
        color={theme.muted}
        numberOfLines={1}
        iosRenderer="label"
      >
        {m(msg("New lead thread"))}
      </Text>
    </Pressable>
  );
}
