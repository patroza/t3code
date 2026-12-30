import { leadTimelineEntries } from "@t3tools/client-runtime/state/lead-threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, T, useMessages } from "gt-react";
import { type ReactNode, useEffect } from "react";

import type { TimelineEntry } from "../../session-logic";
import { useIsLeadThread, useLeadSince, useLeadWorkShown } from "../../state/leadThreads";
import type { AssistantCitationRequest } from "../chat/AssistantCitationSource";
import type { CitedHistory } from "../chat/citationProcedure";
import { toastManager } from "../ui/toast";

function LeadWorking() {
  return (
    <div
      role="status"
      data-testid="lead-working"
      className="chat-content-lane flex items-center gap-2 px-1 py-2 text-xs text-muted-foreground"
    >
      <span aria-hidden className="flex gap-1.5">
        {[0, 1, 2].map((dot) => (
          <span key={dot} className="size-1 rounded-full bg-muted-foreground/60" />
        ))}
      </span>
      <T>Working</T>
    </div>
  );
}

const useHidesLeadWork = (threadRef: ScopedThreadRef | null) => {
  const isLead = useIsLeadThread(threadRef);
  const workShown = useLeadWorkShown(threadRef);
  return isLead && !workShown;
};

const HIDDEN_CITATION: CitedHistory = { _tag: "failed" };

const holdsMessage = (entries: ReadonlyArray<TimelineEntry>, messageId: string) =>
  entries.some((entry) => (entry.kind === "message" ? entry.message.id : entry.id) === messageId);

/** Says so when a quote's source is loaded but is among the work that a lead hides. */
function useHiddenCitation(
  request: AssistantCitationRequest | null,
  entries: ReadonlyArray<TimelineEntry>,
  shown: ReadonlyArray<TimelineEntry>,
): boolean {
  const m = useMessages();
  const messageId = request?.citation.messageId;
  const isHidden =
    messageId !== undefined && holdsMessage(entries, messageId) && !holdsMessage(shown, messageId);
  const hiddenKey = isHidden ? request?.key : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a toast once per click on a quote, after its history loaded
  useEffect(() => {
    if (hiddenKey === undefined) return;
    toastManager.add({
      type: "warning",
      title: m(msg("Couldn't find this message in the conversation")),
    });
  }, [hiddenKey, m]);
  return isHidden;
}

/**
 * ThreadTimeline's hook: a lead's timeline without its own work, any other thread's unchanged. One
 * plain line stands in for the running turn, whose usual header times and counts hidden work.
 */
export function useLeadTimeline<
  Props extends {
    readonly isWorking: boolean;
    readonly footer?: ReactNode;
    readonly citationRequest?: AssistantCitationRequest | null;
    readonly citationHistory?: CitedHistory;
  },
>(
  threadRef: ScopedThreadRef | null,
  props: Props,
  entries: ReadonlyArray<TimelineEntry>,
): Props & { readonly timelineEntries: ReadonlyArray<TimelineEntry> } {
  const leadSince = useLeadSince(threadRef);
  const hidesWork = useHidesLeadWork(threadRef);
  const shown = hidesWork
    ? leadTimelineEntries(entries, { isWorking: props.isWorking, leadSince })
    : entries;
  const isCitationHidden = useHiddenCitation(props.citationRequest ?? null, entries, shown);
  if (!hidesWork) return { ...props, timelineEntries: entries };
  return {
    ...props,
    ...(isCitationHidden ? { citationHistory: HIDDEN_CITATION } : {}),
    timelineEntries: shown,
    isWorking: false,
    footer: (
      <>
        {props.isWorking ? <LeadWorking /> : null}
        {props.footer}
      </>
    ),
  };
}

/** ChatView's hook around what a thread waits on: a lead's panel and question card say it. */
export function HiddenLeadWork({
  threadRef,
  children,
}: {
  threadRef: ScopedThreadRef | null;
  children: ReactNode;
}) {
  return useHidesLeadWork(threadRef) ? null : children;
}
