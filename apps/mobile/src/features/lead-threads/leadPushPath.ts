/** Fork: a notification about several leads opens the list, which is no thread. */
const NEEDS_YOU_PATH = "/needs-you";

/** extractAgentNotificationDeepLink's hook. */
export const leadPushPath = (data: Record<string, unknown> | null): string | null =>
  data?.deepLink === NEEDS_YOU_PATH ? NEEDS_YOU_PATH : null;
