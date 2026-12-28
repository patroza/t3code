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

const CODE_FENCE = /^[ \t]*(?:`{3,}|~{3,})[^\n]*$/gm;

export const hasCodeBlock = (question: string): boolean => question.search(CODE_FENCE) !== -1;

/** A question's text without its Markdown, its lines kept. */
export const questionText = (question: string): string =>
  question
    .replace(CODE_FENCE, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^[ \t]*(?:#{1,6}|>)[ \t]+/gm, "")
    .replace(/^[ \t]*[-*][ \t]+/gm, "• ")
    .replace(/\*\*|__|`/g, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

/** A question's text in one line, without its Markdown, for where a card does not fit. */
export const questionPreview = (question: string): string =>
  question
    .replace(/^\s*(?:`{3,}|~{3,})[^\n]*$/gm, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:#{1,6}|[-*>]|\d+\.)\s+/gm, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
