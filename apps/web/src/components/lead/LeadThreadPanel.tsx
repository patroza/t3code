import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { LeadChild, LeadChildState } from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";
import {
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDotDashedIcon,
  CircleHelpIcon,
  EyeIcon,
  EyeOffIcon,
  ListIcon,
} from "lucide-react";

import {
  leadThreads,
  useIsLeadThread,
  useLeadWork,
  useLeadWorkShown,
} from "../../state/leadThreads";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

type OpenThread = (threadId: ThreadId, environmentId?: EnvironmentId) => void;

const STATE_ICONS = {
  "needs-you": <CircleHelpIcon className="size-3.5 text-warning" />,
  working: <CircleDotDashedIcon className="size-3.5 text-info" />,
  failed: <CircleAlertIcon className="size-3.5 text-destructive" />,
  done: <CircleCheckIcon className="size-3.5 text-muted-foreground" />,
} satisfies Record<LeadChildState, React.ReactNode>;

function useLeadThreadsLabel(count: number) {
  const gt = useGT();
  return count === 0 ? gt`No threads yet` : count === 1 ? gt`1 thread` : gt`${{ count }} threads`;
}

function ChildRow({ child, onOpenThread }: { child: LeadChild; onOpenThread: OpenThread }) {
  const question = child.question?.questions[0]?.question;
  return (
    <li>
      <button
        type="button"
        onClick={() => onOpenThread(child.thread.threadId, child.thread.environmentId)}
        className="flex w-full cursor-pointer items-start gap-2 rounded-md px-2 py-1 text-start text-xs outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      >
        <span className="flex h-4 shrink-0 items-center">{STATE_ICONS[child.state]}</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">{child.title}</span>
          {question ? <span className="line-clamp-2 text-muted-foreground">{question}</span> : null}
        </span>
      </button>
    </li>
  );
}

function ChildGroup({
  label,
  rows,
  collapsed = false,
  onOpenThread,
}: {
  label: string;
  rows: ReadonlyArray<LeadChild>;
  collapsed?: boolean;
  onOpenThread: OpenThread;
}) {
  if (rows.length === 0) return null;
  return (
    <Collapsible defaultOpen={!collapsed}>
      <CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-1.5 px-2 py-1 text-xs text-muted-foreground">
        <span>{label}</span>
        <span className="tabular-nums">{rows.length}</span>
        <ChevronRightIcon className="ms-auto size-3 group-data-[panel-open]:rotate-90" />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <ul aria-label={label}>
          {rows.map((child) => (
            <ChildRow key={threadKey(child.thread)} child={child} onOpenThread={onOpenThread} />
          ))}
        </ul>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function PanelBody({
  threadRef,
  rows,
  onOpenThread,
}: {
  threadRef: ScopedThreadRef;
  rows: ReadonlyArray<LeadChild>;
  onOpenThread: OpenThread;
}) {
  const gt = useGT();
  const workShown = useLeadWorkShown(threadRef);
  const toggleWork = useLeadWork((state) => state.toggle);
  const heading = useLeadThreadsLabel(rows.length);
  const inState = (...states: ReadonlyArray<LeadChildState>) =>
    rows.filter((child) => states.includes(child.state));
  const toggleLabel = workShown ? gt`Hide the lead's own work` : gt`Show the lead's own work`;
  return (
    <div className="flex max-h-[min(28rem,60dvh)] flex-col">
      <div className="flex items-center justify-between ps-2">
        <h2 className="text-sm font-medium">{heading}</h2>
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={toggleLabel}
              aria-pressed={workShown}
              onClick={() => toggleWork(threadRef)}
            />
          }
          label={toggleLabel}
        >
          {workShown ? <EyeOffIcon className="size-3.5" /> : <EyeIcon className="size-3.5" />}
        </SharedTooltipTrigger>
      </div>
      <div className="min-h-0 overflow-y-auto">
        {rows.length === 0 ? (
          <p className="px-2 py-1 text-xs text-muted-foreground">
            <T>Threads the lead starts show up here.</T>
          </p>
        ) : null}
        <ChildGroup label={gt`Needs you`} rows={inState("needs-you")} onOpenThread={onOpenThread} />
        <ChildGroup label={gt`Working`} rows={inState("working")} onOpenThread={onOpenThread} />
        <ChildGroup label={gt`Failed`} rows={inState("failed")} onOpenThread={onOpenThread} />
        <ChildGroup label={gt`Done`} rows={inState("done")} collapsed onOpenThread={onOpenThread} />
      </div>
    </div>
  );
}

function Panel({
  threadRef,
  onOpenThread,
}: {
  threadRef: ScopedThreadRef;
  onOpenThread: OpenThread;
}) {
  const gt = useGT();
  const rows = useAtomValue(leadThreads.childrenAtom(threadRef));
  const label = useLeadThreadsLabel(rows.length);
  const needsYou = rows.filter((child) => child.state === "needs-you").length;
  const body = <PanelBody threadRef={threadRef} rows={rows} onOpenThread={onOpenThread} />;
  return (
    <div className="@container pointer-events-none absolute inset-0 z-10">
      <section
        aria-label={gt`Lead threads`}
        className="pointer-events-auto absolute start-4 top-4 hidden w-64 rounded-xl border border-border bg-card p-2 @min-[82rem]:block"
      >
        {body}
      </section>
      <div className="pointer-events-auto absolute start-3 top-2 @min-[82rem]:hidden">
        <Popover>
          <PopoverTrigger render={<Button size="xs" variant="outline" />}>
            <ListIcon className="size-3.5" />
            {label}
            {needsYou > 0 ? (
              <span className="text-warning-foreground">{gt`${{ count: needsYou }} need you`}</span>
            ) : null}
          </PopoverTrigger>
          <PopoverPopup align="start" className="w-72">
            {body}
          </PopoverPopup>
        </Popover>
      </div>
    </div>
  );
}

/** ChatView's hook over the timeline: the threads a lead manages, grouped by what they need. */
export function LeadThreadPanel({
  threadRef,
  onOpenThread,
}: {
  threadRef: ScopedThreadRef | null;
  onOpenThread: OpenThread;
}) {
  const isLead = useIsLeadThread(threadRef);
  if (threadRef === null || !isLead) return null;
  return <Panel key={threadKey(threadRef)} threadRef={threadRef} onOpenThread={onOpenThread} />;
}
