import { forgetCardAnswers } from "@t3tools/client-runtime/state/card-answer-state";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { getMessages, msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import {
  clearWebThreadOutboxEnvironment,
  removeWebOutboxMessage,
  type WebQueuedThreadMessage,
} from "./threadOutboxFork";

const shownIds = new Set<string>();

export function copyOutboxMessage(message: WebQueuedThreadMessage): void {
  void writeTextToClipboard(message.draftText || message.text).catch(async () => {
    const m = await getMessages();
    toastManager.add({ type: "error", title: m(msg("Could not copy the message.")) });
  });
}

function messagePreview(message: WebQueuedThreadMessage): string {
  return [message.draftText, ...message.attachments.map((attachment) => attachment.name)]
    .filter((part) => part.length > 0)
    .join("\n");
}

/** A deleted thread has no view to show its waiting message in, so a notice stands in for it. */
export function showStrandedOutboxMessage(message: WebQueuedThreadMessage): void {
  if (shownIds.has(message.messageId)) return;
  shownIds.add(message.messageId);
  void getMessages().then((m) => {
    const id = `outbox-stranded:${message.messageId}`;
    toastManager.add({
      ...stackedThreadToast({
        type: "warning",
        title: m(msg("Message not sent: its thread was deleted")),
        description: messagePreview(message),
        timeout: 0,
        actionProps: {
          children: m(msg("Copy message")),
          onClick: () => copyOutboxMessage(message),
        },
        data: {
          hideCopyButton: true,
          secondaryActionProps: {
            children: m(msg("Delete")),
            onClick: () => {
              void removeWebOutboxMessage(message.messageId).then(() => toastManager.close(id));
            },
          },
        },
      }),
      id,
    });
  });
}

/** Removing a server removes what waits for it, like its drafts; the text stays copyable. */
export const discardWebThreadOutboxEnvironment = (environmentId: EnvironmentId) =>
  // Storage that cannot be opened holds nothing to discard.
  Effect.promise(() =>
    Promise.all([
      clearWebThreadOutboxEnvironment(environmentId).then(
        showClearedOutboxMessages,
        () => undefined,
      ),
      forgetCardAnswers(environmentId),
    ]),
  );

async function showClearedOutboxMessages(
  messages: ReadonlyArray<WebQueuedThreadMessage>,
): Promise<void> {
  if (messages.length === 0) return;
  const m = await getMessages();
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      title: m(msg("Messages not sent: their server was removed")),
      description: messages.map(messagePreview).join("\n\n"),
      timeout: 0,
      actionProps: {
        children: m(msg("Copy messages")),
        onClick: () => {
          void writeTextToClipboard(messages.map(messagePreview).join("\n\n")).catch(
            () => undefined,
          );
        },
      },
      data: { hideCopyButton: true },
    }),
  );
}
