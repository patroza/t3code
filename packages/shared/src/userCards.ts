/**
 * Fork: a card an agent puts up with `ask_user`. It is upstream's question that is answered by
 * message, so storing, restoring and answering it is upstream's. Its id says that only the user may
 * answer, which every reader of a request can see without another field on the wire.
 */
const USER_CARD_ID_PREFIX = "ask-user:";

export const userCardId = (uuid: string): string => `${USER_CARD_ID_PREFIX}${uuid}`;

export const isUserCardId = (requestId: string): boolean =>
  requestId.startsWith(USER_CARD_ID_PREFIX);

/** The id the orchestrator gives the message that carries an answer. */
export const isQuestionAnswerMessageId = (messageId: string): boolean =>
  messageId.startsWith("async-answer:");

/** The `ask_user` card this message answers, if it does. */
export const answeredCardOf = (messageId: string): string | null => {
  if (!isQuestionAnswerMessageId(messageId)) return null;
  const requestId = messageId.slice("async-answer:".length);
  return isUserCardId(requestId) ? requestId : null;
};
