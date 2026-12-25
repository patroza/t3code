import { useGT } from "gt-react";
import { WaypointsIcon } from "lucide-react";

import { useQuietThreadShellSelector } from "../../state/entities";
import { useIsLeadThread } from "../../state/leadThreads";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "../CommandPalette.logic";
import {
  useLeadProjectRef,
  useLeadThreadActions,
  useLeadThreadsEnabled,
} from "./useLeadThreadActions";

/** The command palette's hook: start a lead, or turn the open thread into one and back. */
export function useLeadPaletteItems(): ReadonlyArray<CommandPaletteActionItem> {
  const gt = useGT();
  const project = useLeadProjectRef();
  const enabled = useLeadThreadsEnabled(project?.environmentId ?? null);
  const { openThread, setLead, createLead } = useLeadThreadActions();
  const isLead = useIsLeadThread(openThread);
  // A child answers to its lead, so only a listed thread can become one.
  const canLead = useQuietThreadShellSelector(
    openThread,
    (shell) => shell !== null && shell.lineage.relationshipToParent !== "subagent",
  );
  if (project === null || !enabled) return [];
  const icon = <WaypointsIcon className={ITEM_ICON_CLASS} />;
  const searchTerms = ["lead", "captain", "coordinator", "orchestrator", "project"];
  return [
    {
      kind: "action",
      value: "action:new-lead-thread",
      searchTerms,
      title: gt`New lead thread`,
      icon,
      run: () => createLead(project),
    },
    ...(openThread !== null && canLead
      ? [
          {
            kind: "action" as const,
            value: "action:toggle-lead-thread",
            searchTerms,
            title: isLead
              ? gt`Stop leading: make this a normal thread`
              : gt`Make this a lead thread`,
            icon,
            run: async () => {
              await setLead(openThread, !isLead);
            },
          },
        ]
      : []),
  ];
}
