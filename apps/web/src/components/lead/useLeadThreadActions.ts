import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useContext } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { getLocalStorageItem } from "../../hooks/useLocalStorage";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import { randomUUID } from "../../lib/utils";
import { resolveProjectDefaultProviderModelSelection } from "../../providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readProjects, readThreadShell } from "../../state/entities";
import { leadThreads } from "../../state/leadThreads";
import { environmentServerConfigsAtom } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { buildThreadRouteParams, type ThreadRouteTarget } from "../../threadRoutes";
import { getProjectOrderKey } from "@t3tools/client-runtime/state/project-grouping";
import { toastManager } from "../ui/toast";
import { leadCommandSucceeded } from "./leadThreadMenu";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";

const DISABLED = Atom.make(false);
export const useLeadThreadsEnabled = (environmentId: EnvironmentId | null) =>
  useAtomValue(environmentId === null ? DISABLED : leadThreads.enabledAtom(environmentId));

// useHandleNewThread's key. Read here because upstream tests replace that whole module; a renamed
// key only means a lead starts in the first project.
const LAST_USED_PROJECT_STORAGE_KEY = "t3code:last-used-project:v1";

function readLastUsedProjectKey() {
  try {
    return getLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY, Schema.NullOr(Schema.String));
  } catch {
    return null;
  }
}

/** The open thread's or draft's project, else the last used one. */
function readLeadProjectRef(target: ThreadRouteTarget | null): ScopedProjectRef | null {
  const source =
    target?.kind === "server"
      ? readThreadShell(target.threadRef)
      : target?.kind === "draft"
        ? useComposerDraftStore.getState().getDraftSession(target.draftId)
        : null;
  if (source) return { environmentId: source.environmentId, projectId: source.projectId };
  const projects = readProjects();
  const lastUsed = readLastUsedProjectKey();
  const project =
    projects.find((candidate) => getProjectOrderKey(candidate) === lastUsed) ?? projects[0];
  return project ? { environmentId: project.environmentId, projectId: project.id } : null;
}

export const useLeadProjectRef = () => readLeadProjectRef(useThreadRouteTarget());

function modelForLead(ref: ScopedProjectRef, source: ScopedThreadRef | null) {
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(ref.environmentId);
  const settings = config?.settings ?? DEFAULT_SERVER_SETTINGS;
  const project = readProjects().find(
    (candidate) => candidate.environmentId === ref.environmentId && candidate.id === ref.projectId,
  );
  const resolved = resolveProjectSettings(settings, ref.projectId, project).settings;
  return {
    runtimeMode: resolved.defaultRuntimeMode,
    modelSelection:
      resolved.defaultModelSelection ??
      (source === null ? null : readThreadShell(source)?.modelSelection) ??
      resolveProjectDefaultProviderModelSelection(config?.providers ?? [], settings, ref.projectId),
  };
}

export function useLeadThreadActions() {
  const gt = useGT();
  const navigate = useNavigate();
  const target = useThreadRouteTarget();
  const registry = useContext(RegistryContext);
  const openThread = target?.kind === "server" ? target.threadRef : null;

  const settled = (result: Awaited<ReturnType<typeof leadThreads.setLead>>, title?: string) =>
    leadCommandSucceeded(result, title ?? gt`Could not update the lead thread`);

  const catchUp = async (ref: ScopedThreadRef) => {
    const message = { text: gt`Catch me up`, creationSource: "web" as const };
    const result = await leadThreads.catchUp(registry, ref, message);
    if (result !== null) settled(result, gt`Could not ask the lead`);
  };

  const dismissCatchUp = async (ref: ScopedThreadRef) => {
    const result = await leadThreads.dismissCatchUp(registry, ref, randomUUID);
    if (result !== null) settled(result);
  };

  const createLead = async (project: ScopedProjectRef) => {
    if (!readEnvironmentScope(project.environmentId, AuthOrchestrationOperateScope)) return;
    const { modelSelection, runtimeMode } = modelForLead(
      project,
      openThread?.environmentId === project.environmentId ? openThread : null,
    );
    if (modelSelection === null) {
      toastManager.add({ type: "error", title: gt`Set up a provider to start a lead thread` });
      return;
    }
    const { ref, result } = await leadThreads.createLead(
      registry,
      { ...project, creationSource: "web", modelSelection, runtimeMode },
      randomUUID,
    );
    if (!settled(result)) return;
    await navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  };

  return { openThread, createLead, catchUp, dismissCatchUp };
}
