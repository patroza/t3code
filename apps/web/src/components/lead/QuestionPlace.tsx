import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { LeadCard } from "@t3tools/client-runtime/state/lead-threads";
import {
  cardPlace,
  type PlaceRequest,
  placeQuote,
  placeRequestAtom,
} from "@t3tools/client-runtime/state/question-place";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type AnyRouter, useRouter } from "@tanstack/react-router";
import { useEffect } from "react";

import { assistantCitationNavigation } from "../../lib/assistantCitationNavigation";
import { randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { findQuestionPlace } from "../../state/leadThreads";
import {
  isThreadPoppedOut,
  revealThreadPopout,
  showThreadPopoutCitation,
} from "../../threadPopoutStore";
import { buildThreadRouteParams } from "../../threadRoutes";

/** The thread that asks opens at the question, however it is opened next. */
export const askPlace = (card: LeadCard) =>
  appAtomRegistry.set(placeRequestAtom, cardPlace(card.thread, card, Date.now()));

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
