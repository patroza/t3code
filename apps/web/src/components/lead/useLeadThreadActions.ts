import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { LEAD_THREAD_TAG } from "@t3tools/shared/leadThreads";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { readLastUsedProjectKey } from "../../hooks/useHandleNewThread";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import { newThreadId, randomUUID } from "../../lib/utils";
import { resolveProjectDefaultProviderModelSelection } from "../../providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readProjects, readThreadShell } from "../../state/entities";
import { leadThreads } from "../../state/leadThreads";
import { environmentServerConfigsAtom } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams, type ThreadRouteTarget } from "../../threadRoutes";
import { getProjectOrderKey } from "@t3tools/client-runtime/state/project-grouping";
import { toastManager } from "../ui/toast";
import * as Atom from "effect/reactivity/Atom";

const newCommandId = () => CommandId.make(randomUUID());

const DISABLED = Atom.make(false);
export const useLeadThreadsEnabled = (environmentId: EnvironmentId | null) =>
  useAtomValue(environmentId === null ? DISABLED : leadThreads.enabledAtom(environmentId));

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
  const send = useAtomCommand(leadThreads.dispatch, { reportFailure: false });
  const openThread = target?.kind === "server" ? target.threadRef : null;

  const dispatch = async (...args: Parameters<typeof send>) => {
    const result = await send(...args);
    if (result._tag !== "Failure") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not update the lead thread`,
        description: failure instanceof Error ? failure.message : undefined,
      });
    }
    return false;
  };

  const setLead = (ref: ScopedThreadRef, tagged: boolean) =>
    dispatch({
      environmentId: ref.environmentId,
      input: {
        type: "thread.tag.set",
        commandId: newCommandId(),
        threadId: ref.threadId,
        tag: LEAD_THREAD_TAG,
        tagged,
      },
    });

  /** Created and tagged before its first message, so the first turn already gets the lead rules. */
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
    const ref = scopeThreadRef(project.environmentId, newThreadId());
    const created = await dispatch({
      environmentId: project.environmentId,
      input: {
        type: "thread.create",
        commandId: newCommandId(),
        createdBy: "user",
        creationSource: "web",
        threadId: ref.threadId,
        projectId: project.projectId,
        // Upstream names a thread after its first message only while it still has this exact title.
        // oxlint-disable-next-line t3code/no-untranslated-copy -- a stored sentinel, replaced before the user reads it
        title: "New thread",
        modelSelection,
        runtimeMode,
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      },
    });
    if (!created || !(await setLead(ref, true))) return;
    await navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  };

  return { openThread, setLead, createLead };
}
