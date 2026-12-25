import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  LEAD_PROJECTS_KEY,
  LEAD_STATUS_KEY,
  leadRowLayout,
} from "@t3tools/client-runtime/state/lead-row";
import { leadActivityLabel, leadStatus } from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { SidebarRowLayout, SidebarRowToken } from "@t3tools/client-runtime/thread-row-layout";
import { useGT, useMessages } from "gt-react";
import { WaypointsIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import { leadThreads, useIsLeadThread, useLeadProjects } from "../../state/leadThreads";
import { ProjectFavicon } from "../ProjectFavicon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

type LeadRowThread = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "runtime" | "hasPendingUserInput" | "pendingBackgroundTasks"
>;

/** SidebarThreadRow's hook: the user's row layout, with a lead's own two items in it. */
export function useLeadRowProps<
  Props extends {
    readonly thread: LeadRowThread;
    readonly variant: string;
    readonly layout: SidebarRowLayout;
  },
>(props: Props): Props {
  const isLead = useIsLeadThread(scopeThreadRef(props.thread.environmentId, props.thread.id));
  return isLead && props.variant !== "slim"
    ? { ...props, layout: leadRowLayout(props.layout) }
    : props;
}

/** SidebarThreadRow's hook: the items leadRowLayout added. Undefined for every other one. */
export function leadRowItem(token: SidebarRowToken, thread: LeadRowThread): ReactNode | undefined {
  if (token.key === LEAD_PROJECTS_KEY) return <LeadProjectStack thread={thread} />;
  if (token.key === LEAD_STATUS_KEY) return <LeadThreadStatus thread={thread} />;
  return undefined;
}

/** The lead's own project, and how many more its threads are in, like ParticipantStack. */
function LeadProjectStack({ thread }: { thread: LeadRowThread }) {
  const gt = useGT();
  const m = useMessages();
  const projects = useLeadProjects(scopeThreadRef(thread.environmentId, thread.id));
  const [first, ...others] = projects;
  if (first === undefined) return null;
  const names = projects.map(({ title }) => m(title)).join(", ");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            aria-label={gt`Projects: ${{ projects: names }}`}
            data-testid="lead-project-stack"
            className="inline-flex shrink-0 items-center gap-0.5"
          />
        }
      >
        <ProjectFavicon
          project={first.project}
          fallbackProjects={first.iconFallbacks}
          className="size-4 shrink-0"
        />
        {others.length > 0 ? (
          <span className="inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-muted px-0.5 text-4xs font-medium text-muted-foreground">
            +{others.length}
          </span>
        ) : null}
      </TooltipTrigger>
      {/* Above: the row's hover card can open below. */}
      <TooltipPopup side="top" align="start">
        <div className="flex min-w-36 flex-col gap-1">
          {projects.map(({ key, title, project, iconFallbacks }) => (
            <span key={key} className="flex items-center gap-1.5 px-0.5 py-0.5">
              <ProjectFavicon project={project} fallbackProjects={iconFallbacks} />
              <span className="truncate text-foreground">{m(title)}</span>
            </span>
          ))}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

function LeadThreadStatus({ thread }: { thread: LeadRowThread }) {
  const m = useMessages();
  const { needsYou, label } = leadStatus(
    useAtomValue(leadThreads.countsAtom(scopeThreadRef(thread.environmentId, thread.id))),
    leadActivityLabel(thread),
    thread.hasPendingUserInput,
  );
  return (
    <span
      data-testid="lead-thread-status"
      className="flex min-w-0 items-center gap-1.5 text-secondary-label text-xs"
    >
      <WaypointsIcon
        aria-hidden
        className={cn("size-3.5 shrink-0", needsYou ? "text-warning" : "text-icon-muted")}
      />
      <span className="min-w-0 truncate">{m(label)}</span>
    </span>
  );
}
