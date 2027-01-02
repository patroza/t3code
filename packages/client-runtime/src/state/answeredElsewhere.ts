/**
 * Fork: a question that was answered elsewhere while the user was answering it here. What they had
 * written goes to the message field, like for a question that closed without an answer.
 */
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

type IsAnsweredElsewhere = (
  thread: ScopedThreadRef,
  requestId: string,
  answers: Readonly<Record<string, unknown>>,
) => boolean;

let check: IsAnsweredElsewhere = () => false;
/** The sender of answers sets it, as it knows what was answered here. */
export const handleAnsweredElsewhere = (handler: IsAnsweredElsewhere): void => {
  check = handler;
};
/** threadRequests.ts's hook. Also tells the user. */
export const isAnsweredElsewhere: IsAnsweredElsewhere = (thread, requestId, answers) =>
  check(thread, requestId, answers);
