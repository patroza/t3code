import { useAtom, useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  LEAD_CHILD_GROUPS,
  type LeadChild,
  type LeadChildState,
  leadThreadCountLabel,
} from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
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
import { useState } from "react";

import { openLinkedThreadRead } from "../../lib/sideChatPane";
import { leadThreads, useIsLeadThread } from "../../state/leadThreads";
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

function ChildRow({ child, onOpen }: { child: LeadChild; onOpen: (child: LeadChild) => void }) {
  const question = child.question?.questions[0]?.question;
  return (
    <li>
      <button
        type="button"
        onClick={() => onOpen(child)}
        className="flex w-full cursor-pointer items-start gap-2 rounded-md px-2 py-1 text-start text-xs outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      >
        <span className="flex h-4 shrink-0 items-center">{STATE_ICONS[child.state]}</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">{child.title}</span>
          {child.machine === null ? null : (
            <span className="block truncate text-muted-foreground">{child.machine}</span>
          )}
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
  onOpen,
}: {
  label: string;
  rows: ReadonlyArray<LeadChild>;
  collapsed?: boolean;
  onOpen: (child: LeadChild) => void;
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
            <ChildRow key={threadKey(child.thread)} child={child} onOpen={onOpen} />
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
  onOpened,
}: {
  threadRef: ScopedThreadRef;
  rows: ReadonlyArray<LeadChild>;
  onOpenThread: OpenThread;
  onOpened: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const open = (child: LeadChild) => {
    onOpened();
    if (child.readOnly && child.machine !== null) {
      openLinkedThreadRead({
        panelRef: threadRef,
        target: {
          ...child.thread,
          viaEnvironmentId: threadRef.environmentId,
          label: child.machine,
          title: child.title,
        },
        intent: "primary",
        navigate,
      });
      return;
    }
    onOpenThread(child.thread.threadId, child.thread.environmentId);
  };
  const [workShown, setWorkShown] = useAtom(leadThreads.workShownAtom(threadRef));
  const toggleLabel = workShown ? gt`Hide the lead's own work` : gt`Show the lead's own work`;
  return (
    <div className="flex max-h-[min(28rem,60dvh)] flex-col">
      <div className="flex items-center justify-between ps-2">
        <h2 className="text-sm font-medium">{m(leadThreadCountLabel(rows.length))}</h2>
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={toggleLabel}
              aria-pressed={workShown}
              onClick={() => setWorkShown(!workShown)}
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
        {LEAD_CHILD_GROUPS.map(({ state, label }) => (
          <ChildGroup
            key={state}
            label={m(label)}
            rows={rows.filter((child) => child.state === state)}
            collapsed={state === "done"}
            onOpen={open}
          />
        ))}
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
  const m = useMessages();
  const rows = useAtomValue(leadThreads.childrenAtom(threadRef));
  const needsYou = rows.filter((child) => child.state === "needs-you").length;
  // A read-only thread opens beside the lead, which would leave the list covering both.
  const [listOpen, setListOpen] = useState(false);
  const body = (
    <PanelBody
      threadRef={threadRef}
      rows={rows}
      onOpenThread={onOpenThread}
      onOpened={() => setListOpen(false)}
    />
  );
  return (
    <div className="@container pointer-events-none absolute inset-0 z-10">
      <section
        aria-label={gt`Lead threads`}
        className="pointer-events-auto absolute start-4 top-4 hidden w-64 rounded-xl border border-border bg-card p-2 @min-[82rem]:block"
      >
        {body}
      </section>
      <div className="pointer-events-auto absolute start-3 top-2 @min-[82rem]:hidden">
        <Popover open={listOpen} onOpenChange={setListOpen}>
          <PopoverTrigger render={<Button size="xs" variant="outline" />}>
            <ListIcon className="size-3.5" />
            {m(leadThreadCountLabel(rows.length))}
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
