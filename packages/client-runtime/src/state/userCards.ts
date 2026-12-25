/** Fork: `ask_user` cards stay open for long, so they must not take the composer as a question does. */
import { isUserCardId } from "@t3tools/shared/userCards";

import type { ThreadPendingUserInput } from "./threadRequests.ts";

export const splitUserCards = (userInputs: ReadonlyArray<ThreadPendingUserInput>) =>
  userInputs.some((request) => isUserCardId(request.requestId))
    ? {
        userInputs: userInputs.filter((request) => !isUserCardId(request.requestId)),
        userCards: userInputs.filter((request) => isUserCardId(request.requestId)),
      }
    : { userInputs };
