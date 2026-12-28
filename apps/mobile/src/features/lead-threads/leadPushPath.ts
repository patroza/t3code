/** Fork: a notification about several leads opens the list, which is no thread. */
const NEEDS_YOU_PATH = "/needs-you";

/** extractAgentNotificationDeepLink's hook. */
export const leadPushPath = (data: Record<string, unknown> | null): string | null =>
  data?.deepLink === NEEDS_YOU_PATH ? NEEDS_YOU_PATH : null;

/** Of the buttons that answer. modules/t3-lead-push reads the same ids. */
export const ANSWER_ACTION_PREFIX = "lead-answer-";

/** routeAgentNotificationResponseOnce's hook: a button is an answer, and opens nothing. */
export const isLeadAnswer = (response: unknown): boolean =>
  typeof response === "object" &&
  response !== null &&
  "actionIdentifier" in response &&
  typeof response.actionIdentifier === "string" &&
  response.actionIdentifier.startsWith(ANSWER_ACTION_PREFIX);
