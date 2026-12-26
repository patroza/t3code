import { checkInMenuId, leadCheckInLabel } from "@t3tools/client-runtime/state/lead-threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";

import { useLeadActions } from "../../state/leadThreads";
import { useEnvironmentScope } from "../../state/session";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../ui/menu";
import { leadThreadMenu } from "./leadThreadMenu";

/** How often the lead reports by itself. */
export function LeadCheckIns({ threadRef }: { threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const { checkIns } = useLeadActions(threadRef);
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  if (!canOperate || checkIns.length === 0) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            data-testid="lead-check-ins"
            className="flex w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs text-muted-foreground hover:bg-accent/60"
          />
        }
      >
        <T>Check-ins</T>
        <span className="ms-auto truncate">{m(leadCheckInLabel(checkIns))}</span>
        <ChevronDownIcon className="size-3.5 shrink-0" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup
          value={checkIns.find(({ current }) => current)?.id ?? null}
          onValueChange={(id: string) => {
            leadThreadMenu.run(threadRef, checkInMenuId(id), m);
          }}
        >
          {checkIns.map(({ id, label }) => (
            <DropdownMenuRadioItem key={id} value={id} closeOnClick>
              {m(label)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
