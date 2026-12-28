import { useAtomValue } from "@effect/atom-react";
import { needsYouLabel } from "@t3tools/client-runtime/state/lead-threads";

import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { useGT, useMessages } from "gt-react";
import { CircleHelpIcon, WaypointsIcon, ZapIcon } from "lucide-react";

import { leadThreads, useIsLeadThread, useLeadActions } from "../../state/leadThreads";
import { useEnvironmentScope } from "../../state/session";
import {
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
} from "../CommandPalette.logic";
import { openNeedsYou } from "./needsYouOpening";
import { openLeadQuickAdd } from "./quickAddActions";
import { buildLeadMenuItems, leadThreadMenu } from "./leadThreadMenu";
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
  const m = useMessages();
  const project = useLeadProjectRef();
  const enabled = useLeadThreadsEnabled(project?.environmentId ?? null);
  const { openThread, createLead, catchUp } = useLeadThreadActions();
  const isLead = useIsLeadThread(openThread);
  const actions = useLeadActions(openThread);
  const canOperate = useEnvironmentScope(
    openThread?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const waiting = useAtomValue(leadThreads.needsYouButtonAtom);
  const onlySnoozed = useAtomValue(leadThreads.onlySnoozedCountAtom);
  const needsYou =
    waiting === null
      ? []
      : [
          {
            kind: "action" as const,
            value: "action:needs-you",
            searchTerms: [
              "lead",
              "questions",
              "approvals",
              "answer",
              "input",
              "waiting",
              "snoozed",
            ],
            title: m(needsYouLabel(waiting, onlySnoozed)),
            icon: <CircleHelpIcon className={ITEM_ICON_CLASS} />,
            run: async () => openNeedsYou(),
          },
        ];
  const hasLeads = useAtomValue(leadThreads.quickAdd.leadsAtom, (leads) => leads.length > 0);
  const icon = <WaypointsIcon className={ITEM_ICON_CLASS} />;
  const searchTerms = ["lead", "captain", "coordinator", "orchestrator", "project"];
  const quickAdd: CommandPaletteActionItem = {
    kind: "action",
    value: "action:lead-quick-add",
    searchTerms: [...searchTerms, "note", "idea", "thought", "screenshot", "send", "capture"],
    title: gt`Quick add to a lead`,
    icon: <ZapIcon className={ITEM_ICON_CLASS} />,
    shortcutCommand: "lead.quickAdd",
    run: async () => {
      openLeadQuickAdd();
    },
  };
  const quickAddItems = hasLeads ? [quickAdd] : [];
  if (project === null || !enabled) return [...needsYou, ...quickAddItems];
  return [
    ...needsYou,
    ...quickAddItems,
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
    ...(openThread === null
      ? []
      : buildLeadMenuItems(actions, m).map((item) => {
          const row = (entry: Pick<typeof item, "id" | "label">, terms: ReadonlyArray<string>) => ({
            kind: "action" as const,
            value: `action:${entry.id}`,
            searchTerms: terms,
            title: entry.label,
            icon,
            run: async () => {
              leadThreadMenu.run(openThread, entry.id, m);
            },
          });
          if (!item.children) return row(item, searchTerms);
          return {
            kind: "submenu" as const,
            value: `submenu:${item.id}`,
            searchTerms: [
              ...searchTerms,
              ...(item.id === "lead:check-ins"
                ? ["schedule", "report", "status"]
                : ["move", "parent"]),
            ],
            title: item.label,
            icon,
            addonIcon: icon,
            groups: [
              {
                value: "leads",
                label: item.id === "lead:check-ins" ? item.label : gt`Lead threads`,
                items: item.children.map((lead) => row(lead, [lead.label])),
              },
            ],
          };
        })),
  ];
}
