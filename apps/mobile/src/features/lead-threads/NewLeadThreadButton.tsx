import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { useGT, useMessages } from "gt-react-native";
import { useContext, useState } from "react";
import { View } from "react-native";

import { ComposerInlineControl } from "../../components/ComposerToolbar";
import { uuidv4 } from "../../lib/uuid";
import { leadThreads } from "../../state/leadThreads";
import { useEnvironmentScope } from "../../state/session";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { waitForThreadShell, watchShownPage } from "../threads/threadForkNavigation";
import { leadCommandSucceeded } from "./leadThreadMenu";

/**
 * NewTaskDraftScreen's hook: starts a lead with the draft's project and model instead of a thread.
 * Hidden while the project's server has lead threads off. What was typed stays in the draft.
 */
export function NewLeadThreadButton(props: {
  readonly project: Pick<EnvironmentProject, "environmentId" | "id">;
  readonly modelSelection: ModelSelection | null;
  readonly runtimeMode: RuntimeMode;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const selectDetail = useSelectWorkspaceDetail();
  const [starting, setStarting] = useState(false);
  const { project, modelSelection, runtimeMode } = props;
  const enabled = useAtomValue(leadThreads.enabledAtom(project.environmentId));
  const canOperate = useEnvironmentScope(project.environmentId, AuthOrchestrationOperateScope);
  if (!enabled || !canOperate || modelSelection === null) return null;
  const createLead = async () => {
    setStarting(true);
    const stillOnDraft = watchShownPage();
    const { ref, result } = await leadThreads.createLead(
      registry,
      {
        environmentId: project.environmentId,
        projectId: project.id,
        modelSelection,
        runtimeMode,
        creationSource: "mobile",
      },
      uuidv4,
    );
    const opens =
      leadCommandSucceeded(result, m) && (await waitForThreadShell(ref)) && stillOnDraft();
    setStarting(false);
    if (opens) selectDetail({ name: "Thread", params: ref });
  };
  return (
    <View testID="new-lead-thread" className="items-center">
      <ComposerInlineControl
        icon="point.3.connected.trianglepath.dotted"
        label={gt`New lead thread`}
        showChevron={false}
        maxWidth="100%"
        disabled={props.disabled || starting}
        onPress={() => void createLead()}
      />
    </View>
  );
}
