import { useGT } from "gt-react";
import { WaypointsIcon } from "lucide-react";

import { SidebarHeaderIconButton } from "../sidebar/SidebarThreadHeader";
import {
  useLeadProjectRef,
  useLeadThreadActions,
  useLeadThreadsEnabled,
} from "./useLeadThreadActions";

/** SidebarThreadHeader's hook, hidden while the project's server has lead threads off. */
export function NewLeadThreadButton() {
  const gt = useGT();
  const project = useLeadProjectRef();
  const enabled = useLeadThreadsEnabled(project?.environmentId ?? null);
  const { createLead } = useLeadThreadActions();
  if (project === null || !enabled) return null;
  return (
    <SidebarHeaderIconButton
      label={gt`New lead thread`}
      data-testid="new-lead-thread"
      onClick={() => void createLead(project)}
    >
      <WaypointsIcon />
    </SidebarHeaderIconButton>
  );
}
