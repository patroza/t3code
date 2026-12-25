import { useAtomValue } from "@effect/atom-react";
import { collectInlineContextIds } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { T, msg, useGT, useMessages } from "gt-react";
import { Clock3Icon, CopyIcon, PencilIcon, RotateCwIcon, XIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { environmentPresentations } from "../../state/presentation";
import {
  holdWebOutboxMessage,
  removeWebOutboxMessage,
  retryWebOutboxMessage,
  saveEditedWebOutboxMessage,
  webOutboxForThreadAtom,
  type WebQueuedThreadMessage,
} from "../../state/threadOutboxFork";
import { copyOutboxMessage } from "../../state/threadOutboxNoticesFork";
import { useQuietThreadProjection } from "../../state/entities";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

/** The thread's footer, followed by the messages this device still has to deliver to it. */
export function useOutboxFooter(threadRef: ScopedThreadRef, footer: ReactNode): ReactNode {
  const waiting = useAtomValue(webOutboxForThreadAtom(scopedThreadKey(threadRef)));
  if (waiting.length === 0) return footer;
  return (
    <>
      {footer}
      <ThreadOutboxMessages threadRef={threadRef} waiting={waiting} />
    </>
  );
}

function ThreadOutboxMessages({
  threadRef,
  waiting,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly waiting: ReadonlyArray<WebQueuedThreadMessage>;
}) {
  const gt = useGT();
  const projection = useQuietThreadProjection(threadRef)?.projection;
  const serverLabel = useAtomValue(environmentPresentations.presentationsAtom).get(
    threadRef.environmentId,
  )?.entry.target.label;
  // A message whose answer got lost is already in the thread while its delivery is confirmed.
  const shown = waiting.filter(
    (message) => !projection?.messages.some((committed) => committed.id === message.messageId),
  );
  if (shown.length === 0) return null;
  return (
    <ol
      className="chat-content-lane flex flex-col items-end gap-3"
      aria-label={gt`Messages waiting to be sent`}
      data-testid="thread-outbox"
    >
      {shown.map((message, index) => (
        <OutboxMessageRow
          key={message.messageId}
          message={message}
          threadKey={scopedThreadKey(threadRef)}
          behindAttention={index > 0 && shown[0]?.status === "failed"}
          serverLabel={serverLabel ?? null}
        />
      ))}
    </ol>
  );
}

function OutboxMessageRow({
  message,
  threadKey,
  behindAttention,
  serverLabel,
}: {
  readonly message: WebQueuedThreadMessage;
  readonly threadKey: string;
  readonly behindAttention: boolean;
  readonly serverLabel: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const { messageId } = message;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the message in the outbox, which every window delivers from, while it is edited here
  useEffect(
    () => (editing ? holdWebOutboxMessage(messageId, threadKey) : undefined),
    [editing, messageId, threadKey],
  );

  const failed = message.status === "failed";
  const text = composerFileLinksToPlainText(
    replaceComposerContextReferences(message.draftText, (reference) => reference.label),
  );
  const hint =
    message.attention === "waited-long"
      ? gt`Waited more than a day. Send it now?`
      : message.attention === "thread-gone"
        ? gt`Not sent: this thread was deleted`
        : failed
          ? (message.failureReason ?? gt`Failed to send message.`)
          : message.status === "sending"
            ? gt`Sending`
            : behindAttention
              ? gt`Waits for the message above`
              : serverLabel === null
                ? gt`Waiting to be sent`
                : gt`Waiting for ${{ server: serverLabel }}`;
  // Only plain text edits in place, and only while no server can have it yet.
  const editable =
    message.status !== "sending" &&
    message.dispatchAttempted !== true &&
    message.draftText.length > 0 &&
    collectInlineContextIds(message.draftText).length === 0;

  const report = (result: Promise<unknown>) =>
    void result.catch(() => {
      toastManager.add({ type: "error", title: m(msg("Could not change the waiting message")) });
    });
  const save = () => {
    const at = message.text.lastIndexOf(message.draftText);
    const nextText =
      at < 0
        ? draft
        : message.text.slice(0, at) + draft + message.text.slice(at + message.draftText.length);
    report(
      saveEditedWebOutboxMessage(messageId, { text: nextText, draftText: draft }).then((result) => {
        if (result._tag !== "saved") {
          toastManager.add({ type: "info", title: m(msg("The message was already sent")) });
        }
        setEditing(false);
      }),
    );
  };

  return (
    <li className="flex w-full flex-col items-end gap-1" data-outbox-status={message.status}>
      <div className="w-full max-w-[80%] rounded-2xl border border-dashed border-border px-3 py-2 text-sm">
        {editing ? (
          <Textarea
            autoFocus
            aria-label={gt`Edit waiting message`}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
        ) : (
          <p className="line-clamp-6 whitespace-pre-wrap break-words">{text}</p>
        )}
        {message.attachments.length > 0 ? (
          <p className="truncate text-muted-foreground text-xs">
            {message.attachments.map((attachment) => attachment.name).join(", ")}
          </p>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-1 text-muted-foreground text-xs">
        {editing ? (
          <>
            <Button size="xs" variant="ghost" onClick={() => setEditing(false)}>
              <T>Cancel</T>
            </Button>
            <Button size="xs" disabled={draft.trim().length === 0} onClick={save}>
              <T>Save</T>
            </Button>
          </>
        ) : (
          <>
            <span className="flex items-center gap-1 px-1">
              <Clock3Icon aria-hidden className="size-3 shrink-0" />
              {hint}
            </span>
            {failed ? (
              <Button
                size="xs"
                variant="ghost-muted"
                onClick={() => report(retryWebOutboxMessage(messageId))}
              >
                <RotateCwIcon />
                <T>Send</T>
              </Button>
            ) : null}
            <RowAction label={gt`Copy message`} onClick={() => copyOutboxMessage(message)}>
              <CopyIcon />
            </RowAction>
            {editable ? (
              <RowAction
                label={gt`Edit waiting message`}
                onClick={() => {
                  setDraft(message.draftText);
                  setEditing(true);
                }}
              >
                <PencilIcon />
              </RowAction>
            ) : null}
            {message.status === "sending" ? null : (
              <RowAction
                label={gt`Delete waiting message`}
                onClick={() => report(removeWebOutboxMessage(messageId))}
              >
                <XIcon />
              </RowAction>
            )}
          </>
        )}
      </div>
    </li>
  );
}

function RowAction(props: {
  readonly label: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={props.label}
          onClick={props.onClick}
        />
      }
      label={props.label}
    >
      {props.children}
    </SharedTooltipTrigger>
  );
}
