import { needsYouLabel } from "@t3tools/client-runtime/state/lead-threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { useGT, useMessages } from "gt-react";
import { CircleHelpIcon, WaypointsIcon } from "lucide-react";

import { useEnvironmentScope } from "../../state/session";
import {
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
} from "../CommandPalette.logic";
import { openNeedsYou } from "./NeedsYou";
import { buildLeadMenuItems, leadThreadMenu } from "./leadThreadMenu";
import {
  useLeadProjectRef,
  useLeadThreadActions,
  useLeadThreadsEnabled,
} from "./useLeadThreadActions";
import { useAtomValue } from "@effect/atom-react";
import { leadThreads, useIsLeadThread, useLeadActions } from "../../state/leadThreads";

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
  const waiting = useAtomValue(leadThreads.needsYouCountAtom);
  const needsYou =
    waiting === 0
      ? []
      : [
          {
            kind: "action" as const,
            value: "action:needs-you",
            searchTerms: ["lead", "questions", "approvals", "answer", "input", "waiting"],
            title: m(needsYouLabel(waiting)),
            icon: <CircleHelpIcon className={ITEM_ICON_CLASS} />,
            run: async () => openNeedsYou(),
          },
        ];
  const icon = <WaypointsIcon className={ITEM_ICON_CLASS} />;
  const searchTerms = ["lead", "captain", "coordinator", "orchestrator", "project"];
  if (project === null || !enabled) return needsYou;
  return [
    ...needsYou,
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
