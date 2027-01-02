import { expect, it, vi } from "vite-plus/test";

import { routeAgentNotificationResponseOnce } from "../agent-awareness/notificationPayload";

it("a button on a lead's notification answers, and only a tap opens the card", () => {
  const navigate = vi.fn();
  const press = (actionIdentifier: string) =>
    routeAgentNotificationResponseOnce({
      handledResponseIds: new Set(),
      response: {
        actionIdentifier,
        notification: {
          request: { identifier: "one", content: { data: { deepLink: "/needs-you" } } },
        },
      },
      navigate,
    });
  press("lead-answer-1");
  press("lead-answer-reply");
  expect(navigate).not.toHaveBeenCalled();
  press("expo.modules.notifications.actions.DEFAULT");
  expect(navigate).toHaveBeenCalledWith("/needs-you");
});
