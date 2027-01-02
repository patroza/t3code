import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { LeadCard } from "@t3tools/client-runtime/state/lead-threads";
import {
  approvalPlace,
  cardPlace,
  type PlaceRequest,
  placeQuote,
  placeRequestAtom,
} from "@t3tools/client-runtime/state/question-place";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import { type EnvironmentId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type AnyRouter, useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ArrowUpRightIcon } from "lucide-react";
import { type ReactNode, useEffect } from "react";

import { assistantCitationNavigation } from "../../lib/assistantCitationNavigation";
import { randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { findQuestionPlace, useIsLeadThread } from "../../state/leadThreads";
import {
  isThreadPoppedOut,
  revealThreadPopout,
  showThreadPopoutCitation,
} from "../../threadPopoutStore";
import { buildThreadRouteParams } from "../../threadRoutes";
import { InlineButton } from "../ui/button";
import { SnoozeQuestionButton } from "./SnoozeQuestion";

/** The thread that asks opens at the question, however it is opened next. */
export const askPlace = (card: LeadCard) =>
  appAtomRegistry.set(placeRequestAtom, cardPlace(card, Date.now()));

/** A card's heading, the way to where its question came up. */
export function PlaceHeading({
  title,
  text,
  onShow,
}: {
  /** Of the thread that asks. A card inside its own thread has none. */
  title: string;
  text: string;
  onShow: () => void;
}) {
  const gt = useGT();
  return (
    <InlineButton
      className="max-w-full min-w-0 shrink"
      touchTarget="padded"
      aria-label={[gt`Show in conversation`, title || text].join(": ")}
      data-testid="show-place"
      onClick={onShow}
    >
      <span className="truncate">{text}</span>
      <ArrowUpRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
    </InlineButton>
  );
}

type OpenThread = (threadId: ThreadId, environmentId?: EnvironmentId) => void;

export function ApprovalHeading({
  entry,
  onShow,
}: {
  entry: ChildThreadApproval;
  onShow: () => void;
}) {
  const gt = useGT();
  const { title, thread, approval } = entry;
  return (
    <span className="flex items-center justify-between gap-2">
      <PlaceHeading title={title} text={gt`Approval from ${{ title }}`} onShow={onShow} />
      <SnoozeQuestionButton thread={thread} requestId={approval.requestId} />
    </span>
  );
}

/** ChatView's hook for ChildThreadApprovals: in a lead, an approval's heading leads to where it came up. */
export function useApprovalHeading(threadRef: ScopedThreadRef | null, onOpenThread: OpenThread) {
  const isLead = useIsLeadThread(threadRef);
  return (entry: ChildThreadApproval): ReactNode =>
    isLead ? (
      <ApprovalHeading
        entry={entry}
        onShow={() => {
          appAtomRegistry.set(placeRequestAtom, approvalPlace(entry, Date.now()));
          onOpenThread(entry.thread.threadId, entry.thread.environmentId);
        }}
      />
    ) : undefined;
}

/** Opens the thread that asked, in its own window if it has one, at the question. */
export function openAtQuestion(router: Pick<AnyRouter, "navigate">, request: PlaceRequest): void {
  appAtomRegistry.set(placeRequestAtom, request);
  if (revealThreadPopout(request.thread)) return;
  void router.navigate({
    to: "/$environmentId/$threadId",
    params: buildThreadRouteParams(request.thread),
  });
}

function PlaceSearch({ request }: { request: PlaceRequest }) {
  const router = useRouter();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the thread's history up to the question, then sends the router there
  useEffect(
    () =>
      findQuestionPlace(appAtomRegistry, request, (place) => {
        appAtomRegistry.set(placeRequestAtom, null);
        const text = place === null ? null : placeQuote(place.text);
        if (place === null || text === null) return;
        const { thread } = request;
        // A quote link already scrolls to a message, opens its fold and marks the words.
        const citation = {
          version: 1 as const,
          ...thread,
          messageId: MessageId.make(place.id),
          text,
          start: 0,
          end: text.length,
          prefix: "",
          suffix: "",
        };
        if (isThreadPoppedOut(thread)) {
          showThreadPopoutCitation(thread, { citation, activation: randomUUID() });
          return;
        }
        // In place of the plain visit, so that Back leaves the thread.
        void router.navigate({ ...assistantCitationNavigation(citation, null), replace: true });
      }),
    [request, router],
  );
  return null;
}

/** In every thread; reads its messages only while it is asked for a place. */
export function QuestionPlaceJump({ threadRef }: { threadRef: ScopedThreadRef }) {
  const request = useAtomValue(placeRequestAtom);
  return request !== null && scopedThreadKey(request.thread) === scopedThreadKey(threadRef) ? (
    <PlaceSearch request={request} />
  ) : null;
}
