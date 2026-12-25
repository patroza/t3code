import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { useGT } from "gt-react";
import { WaypointsIcon } from "lucide-react";

import { useQuietThreadShellSelector } from "../../state/entities";
import { useIsLeadThread, useLeadPlacement } from "../../state/leadThreads";
import { useEnvironmentScope } from "../../state/session";
import {
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
} from "../CommandPalette.logic";
import {
  useLeadProjectRef,
  useLeadThreadActions,
  useLeadThreadsEnabled,
} from "./useLeadThreadActions";

/** The command palette's hook: start a lead, or turn the open thread into one and back. */
export function useLeadPaletteItems(): ReadonlyArray<
  CommandPaletteActionItem | CommandPaletteSubmenuItem
> {
  const gt = useGT();
  const project = useLeadProjectRef();
  const enabled = useLeadThreadsEnabled(project?.environmentId ?? null);
  const { openThread, setLead, putUnderLead, createLead, catchUp } = useLeadThreadActions();
  const isLead = useIsLeadThread(openThread);
  const placement = useLeadPlacement(openThread);
  const canOperate = useEnvironmentScope(
    openThread?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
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
    ...(openThread !== null && isLead && canOperate
      ? [
          {
            kind: "action" as const,
            value: "action:lead-catch-me-up",
            searchTerms: [...searchTerms, "summary", "recap", "away", "news"],
            title: gt`Catch me up`,
            icon,
            run: () => catchUp(openThread),
          },
        ]
      : []),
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
    ...(openThread !== null && canLead && placement.choices.some((lead) => !lead.current)
      ? [
          {
            kind: "submenu" as const,
            value: "submenu:put-under-lead",
            searchTerms: [...searchTerms, "move", "parent"],
            title: gt`Put under a lead`,
            icon,
            addonIcon: icon,
            groups: [
              {
                value: "leads",
                label: gt`Lead threads`,
                items: placement.choices
                  .filter((lead) => !lead.current)
                  .map((lead) => ({
                    kind: "action" as const,
                    value: `put-under-lead:${lead.ref.environmentId}:${lead.ref.threadId}`,
                    searchTerms: [lead.title],
                    title: lead.title,
                    icon,
                    run: () => putUnderLead(openThread, lead),
                  })),
              },
            ],
          },
        ]
      : []),
    ...(openThread !== null && placement.tag !== null
      ? [
          {
            kind: "action" as const,
            value: "action:take-out-of-lead",
            searchTerms,
            title: gt`Take out of its lead`,
            icon,
            run: () => putUnderLead(openThread, null),
          },
        ]
      : []),
  ];
}
