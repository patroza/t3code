import { useAtom, useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  LEAD_CHILD_GROUPS,
  type LeadChild,
  type LeadChildMark,
  type LeadRowChild,
  type LeadBarPart,
  leadBarSummary,
  stopsWithLead,
} from "@t3tools/client-runtime/state/lead-threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { questionPreview } from "@t3tools/shared/userCards";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  CircleHelpIcon,
  EyeIcon,
  EyeOffIcon,
  SquareIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import { useQuietThreadShell, useQuietThreadShellSelector } from "../../state/entities";
import { openLinkedThreadRead } from "../../lib/sideChatPane";
import { leadThreads, useIsLeadThread } from "../../state/leadThreads";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { LeadBrief } from "./LeadBrief";
import { LeadCheckIns } from "./LeadCheckIns";

const MARK_ICONS = {
  "needs-you": <CircleHelpIcon className="size-4 fill-warning text-card" />,
  ready: <CircleCheckIcon className="size-4 fill-success text-card" />,
  working: <CircleDashedIcon className="size-4 text-info" />,
  waiting: <CircleDotDashedIcon className="size-4 text-muted-foreground" />,
  failed: <CircleAlertIcon className="size-4 text-destructive" />,
  done: <CircleCheckIcon className="size-4 text-success" />,
} satisfies Record<LeadChildMark, ReactNode>;

type OpenChild = (child: LeadChild) => void;

export function ChildRows<Row extends LeadRowChild & { readonly id?: string }>({
  label,
  rows,
  onOpen,
  overview,
}: {
  label: string;
  rows: ReadonlyArray<Row>;
  onOpen: (child: Row) => void;
  /** What a row has in the overview, where a greyed one stays readable. */
  overview?: (child: Row) => { details: string; leading: ReactNode; trailing: ReactNode };
}) {
  const m = useMessages();
  return (
    <ul aria-label={label}>
      {rows.map((child) => {
        const question = questionPreview(child.question?.questions[0]?.question ?? "");
        const extra = overview?.(child);
        const details =
          extra?.details ?? [child.reason?.(m), child.machine].filter(Boolean).join(" · ");
        const key = child.thread === null ? child.id : threadKey(child.thread);
        return (
          <li key={key} data-entry={key}>
            <button
              type="button"
              disabled={child.thread === null}
              onClick={() => onOpen(child)}
              data-receded={child.receded}
              className={cn(
                "flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-start text-xs outline-none enabled:cursor-pointer enabled:hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                child.receded &&
                  (extra
                    ? "text-muted-foreground"
                    : "opacity-60 hover:opacity-100 focus-visible:opacity-100"),
                extra && !details && "max-sm:py-3.5",
                child.receded && child.mark === "done" && "grayscale",
              )}
            >
              {child.mark === null ? null : (
                <span className="flex h-4 shrink-0 items-center">{MARK_ICONS[child.mark]}</span>
              )}
              {extra?.leading}
              <span className="min-w-0 flex-1">
                <span
                  className="block truncate text-sm/4 font-medium"
                  dir={textDirection(child.title)}
                >
                  {child.title}
                </span>
                {details ? (
                  <span
                    className={cn(
                      "mt-1 block text-muted-foreground",
                      extra ? "truncate" : "wrap-anywhere",
                    )}
                  >
                    {details}
                  </span>
                ) : null}
                {extra || !child.needs ? null : (
                  <span className="mt-1 block wrap-anywhere text-muted-foreground">
                    {child.needs(m)}
                  </span>
                )}
                {question ? (
                  <span className="mt-1 line-clamp-2 text-muted-foreground">{question}</span>
                ) : null}
              </span>
              {extra?.trailing}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export const GROUP_HEADING_CLASS_NAME =
  "flex w-full items-center gap-1.5 px-2 py-1.5 text-xs text-muted-foreground";

function StopButton({
  threadRef,
  rows,
}: {
  threadRef: ScopedThreadRef;
  rows: ReadonlyArray<LeadChild>;
}) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const leadRuns = useQuietThreadShellSelector(
    threadRef,
    (shell) => shell?.runtime?.status === "running",
  );
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn, "stop lead thread");
  const running = rows.filter(stopsWithLead);
  if (!canOperate || (!leadRuns && running.length === 0)) return null;
  const label = gt`Stop the lead and its threads`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={label}
          onClick={() => {
            // The lead first, or a stopped thread's result would wake it into starting another.
            for (const target of [
              ...(leadRuns ? [threadRef] : []),
              ...running.map((child) => child.thread),
            ]) {
              void interrupt({
                environmentId: target.environmentId,
                input: { threadId: target.threadId },
              });
            }
          }}
        />
      }
      label={label}
    >
      <SquareIcon className="size-3 fill-current" />
    </SharedTooltipTrigger>
  );
}

const PART_CLASSES: Partial<Record<LeadBarPart["key"], string>> = {
  "needs-you": "text-warning-foreground",
  total: "font-normal text-muted-foreground",
};

function Panel({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const rows = useAtomValue(leadThreads.childrenAtom(threadRef));
  const needsYou = useAtomValue(leadThreads.countsAtom(threadRef))["needs-you"];
  const summary = leadBarSummary(rows, needsYou, useQuietThreadShell(threadRef), m);
  const [workShown, setWorkShown] = useAtom(leadThreads.workShownAtom(threadRef));
  const open: OpenChild = (child) => {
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
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(child.thread),
    });
  };
  const toggleLabel = workShown ? gt`Hide the lead's own work` : gt`Show the lead's own work`;
  return (
    <section aria-label={gt`Lead threads`} className="p-2">
      <div className="flex items-center ps-2">
        {/* What does not fit wraps out of sight whole, the total first, so no number is cut. */}
        <h2
          aria-label={summary.spoken}
          className="flex h-lh min-w-0 flex-1 flex-wrap overflow-hidden text-xs font-medium tabular-nums"
        >
          {summary.parts.map(({ key, text }) => (
            <span key={key} className={cn("truncate whitespace-pre", PART_CLASSES[key])}>
              {text}
            </span>
          ))}
        </h2>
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
        <StopButton threadRef={threadRef} rows={rows} />
      </div>
      <LeadBrief threadRef={threadRef} />
      <LeadCheckIns threadRef={threadRef} />
      {rows.length === 0 ? (
        <p className="px-2 py-1 text-xs text-muted-foreground">
          <T>Threads the lead starts show up here.</T>
        </p>
      ) : null}
      {LEAD_CHILD_GROUPS.map(({ state, label }) => {
        const group = rows.filter((child) => child.state === state);
        if (group.length === 0) return null;
        const heading = (
          <>
            <span>{m(label)}</span>
            {/* The bar above counts questions, which a number of threads would seem to contradict. */}
            {state === "needs-you" ? null : <span className="tabular-nums">{group.length}</span>}
          </>
        );
        const list = <ChildRows label={m(label)} rows={group} onOpen={open} />;
        return state === "settled" ? (
          <Collapsible key={state}>
            <CollapsibleTrigger
              className={`group cursor-pointer rounded-lg hover:bg-accent/60 ${GROUP_HEADING_CLASS_NAME}`}
            >
              {heading}
              <ChevronRightIcon className="ms-auto size-3.5 group-data-[panel-open]:rotate-90" />
            </CollapsibleTrigger>
            <CollapsiblePanel>{list}</CollapsiblePanel>
          </Collapsible>
        ) : (
          <div key={state}>
            <div className={GROUP_HEADING_CLASS_NAME}>{heading}</div>
            {list}
          </div>
        );
      })}
    </section>
  );
}

/** ThreadDetailsCard's hook: a lead's threads take the place of the thread's own details. */
export function LeadThreadDetails({
  threadRef,
  children,
}: {
  threadRef: ScopedThreadRef;
  children: ReactNode;
}) {
  return useIsLeadThread(threadRef) ? (
    <Panel key={threadKey(threadRef)} threadRef={threadRef} />
  ) : (
    children
  );
}
