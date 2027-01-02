/** Fork: where an answer goes when its thread has moved to another machine since. */
import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadHandoff } from "@t3tools/contracts/orchestrationV2";
import { movedRequestId } from "@t3tools/shared/movedThread";

interface AnswerPlace extends ScopedThreadRef {
  readonly requestId: RuntimeRequestId;
}

const MAX_MOVES = 8;

/**
 * Follows the thread's own "moved to" address. The app then answers there with the user's session
 * on that machine: no machine passes an answer on in the user's name.
 */
export const movedAnswerPlace = (
  { environmentId, threadId, requestId }: AnswerPlace,
  handoffOf: (thread: ScopedThreadRef) => OrchestrationV2ThreadHandoff | null | undefined,
): AnswerPlace => {
  let place: AnswerPlace = { environmentId, threadId, requestId };
  for (let moves = 0; moves < MAX_MOVES; moves++) {
    const handoff = handoffOf(place);
    if (handoff?.state !== "departed") break;
    place = {
      environmentId: handoff.environmentId,
      threadId: handoff.threadId,
      requestId: RuntimeRequestId.make(movedRequestId(handoff.threadId, place.requestId)),
    };
  }
  return place;
};
