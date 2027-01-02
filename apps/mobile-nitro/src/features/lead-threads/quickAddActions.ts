/** Fork: what the quick add box does. Its text and images are a composer draft of its own. */
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  LEAD_QUICK_ADD_DRAFT,
  type QuickAddLead,
} from "@t3tools/client-runtime/state/lead-quick-add";
import {
  createLeadQuickAddOutbox,
  type SendOutcome,
} from "@t3tools/client-runtime/state/lead-quick-add-outbox";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  resolveThreadOutboxDeliveryAction,
  shouldRetryThreadOutboxDelivery,
} from "@t3tools/client-runtime/state/thread-outbox";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { restoreAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";

import { clearWhenEnvironmentRemoved } from "../../connection/environmentOwnedData.ts";
import { m } from "../../i18n/messages.ts";
import { randomUUID, t3Platform } from "../../platform/native.ts";
import { discardAttachmentFiles, SavedDraftAttachment } from "../../state/attachmentCache.ts";
import {
  addSharedAttachmentFiles,
  draftImportsPending,
  readDraftAttachments,
  restoreDraftAttachments,
  takeDraftAttachments,
  uploadAttachmentsForSend,
} from "../../state/composerAttachments.ts";
import {
  clearComposerDraft,
  readComposerDraft,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "../../state/composerDrafts.ts";
import { environmentPresentations, environmentShell } from "../../state/environments.ts";
import { readLastingFile } from "../../state/lastingFile.ts";
import { leadThreads } from "../../state/leadThreads.ts";
import { readPreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, sessionHasScope } from "../../state/server.ts";
import { workspaceStateAtom } from "../../state/threadList.ts";
import { environmentThreadShells, threadEnvironment } from "../../state/threads.ts";
import { alert, chooseOption, showAlert } from "../../ui/uikit.ts";
import { mergeSharedText, type ParsedIncomingShare } from "../sharing/incomingShareModel.ts";

const { quickAdd } = leadThreads;
const FILE = "lead-quick-add.json";

const WaitingQuickAdd = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  messageId: MessageId,
  commandId: CommandId,
  attempted: Schema.optional(Schema.Boolean),
  leadTitle: Schema.String,
  text: Schema.String,
  attachments: Schema.Array(SavedDraftAttachment),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  dispatchMode: Schema.Literals(["auto", "queue", "steer", "restart"]),
  createdAt: Schema.String,
});
export type WaitingQuickAdd = typeof WaitingQuickAdd.Type;
const decodeFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ messages: Schema.Array(Schema.Unknown) })),
);
const encodeFile = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ messages: Schema.Array(WaitingQuickAdd) })),
);

/** Whether a message to a thread on this machine can go out: connected, listed and allowed. */
const readyAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      resolveThreadOutboxDeliveryAction({
        isCreation: true,
        threadExists: false,
        shellStatus: get(environmentShell.statusAtom(environmentId)),
        environmentConnected:
          get(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected",
      }) === "send" &&
      sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationOperateScope,
      ),
  ),
);

async function send(message: WaitingQuickAdd, signal: AbortSignal): Promise<SendOutcome> {
  const { environmentId, threadId, messageId, commandId, createdAt } = message;
  const listed = appAtomRegistry
    .get(environmentThreadShells.threadShellsAtom)
    .some((shell) => shell.environmentId === environmentId && shell.id === threadId);
  if (!listed) return { _tag: "Refused", reason: m(msg("This lead is no longer there.")) };
  const uploaded = await uploadAttachmentsForSend(environmentId, message.attachments, signal);
  if (uploaded._tag === "Failed") {
    return uploaded.temporary || !appAtomRegistry.get(readyAtom(environmentId))
      ? { _tag: "Retry" }
      : { _tag: "Refused", reason: uploaded.message };
  }
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.startTurn,
    {
      environmentId,
      input: {
        commandId,
        creationSource: "mobile",
        threadId,
        message: {
          messageId,
          role: "user",
          text: restoreAttachmentOnlyBootstrapPrompt(message.text, uploaded.references.length > 0),
          attachments: uploaded.references,
        },
        modelSelection: message.modelSelection,
        runtimeMode: message.runtimeMode,
        interactionMode: message.interactionMode,
        dispatchMode: message.dispatchMode,
        createdAt,
      },
    },
    { reportFailure: false, signal },
  );
  if (result._tag === "Success") return { _tag: "Sent" };
  const error = Cause.squash(result.cause);
  if (Cause.hasInterrupts(result.cause) || shouldRetryThreadOutboxDelivery(error)) {
    return { _tag: "Retry" };
  }
  return {
    _tag: "Refused",
    reason:
      (error instanceof Error ? (errorDisplayMessage(error, m) ?? error.message) : null) ??
      m(msg("Failed to send message.")),
  };
}

// Uploads that finished in the box are kept until the message that uses them left.
const uploadHolds = new Map<MessageId, () => void>();
function releaseUploads(messageId: MessageId) {
  uploadHolds.get(messageId)?.();
  uploadHolds.delete(messageId);
}

/** Puts a message back in the box, ahead of what was typed since. */
function giveBack(message: WaitingQuickAdd) {
  const { text } = readComposerDraft(LEAD_QUICK_ADD_DRAFT);
  setComposerDraftText(LEAD_QUICK_ADD_DRAFT, mergeSharedText(message.text, text));
  if (message.attachments.length > 0) {
    restoreDraftAttachments(
      LEAD_QUICK_ADD_DRAFT,
      appAtomRegistry.get(quickAdd.targetAtom)?.ref.environmentId ?? message.environmentId,
      message.attachments,
    );
  }
  releaseUploads(message.messageId);
}

const outbox = createLeadQuickAddOutbox<WaitingQuickAdd>({
  registry: appAtomRegistry,
  load: async () => {
    const raw = await readLastingFile(FILE);
    const saved = raw === undefined ? Option.none() : decodeFile(raw);
    // One unreadable message drops only itself.
    return Option.isSome(saved) ? saved.value.messages.filter(Schema.is(WaitingQuickAdd)) : [];
  },
  save: async (messages) => {
    await t3Platform().writeDocumentFile(FILE, encodeFile({ messages }));
  },
  readyAtom,
  send,
  refused: (message, reason) => {
    giveBack(message);
    alert(
      m(msg`Could not send to ${{ lead: message.leadTitle }}`),
      `${reason}\n${m(msg("Your message is back in Quick add."))}`,
    );
  },
  discard: (message) => {
    releaseUploads(message.messageId);
    discardAttachmentFiles(message.attachments);
  },
});
export const waitingQuickAddsAtom = outbox.waitingAtom;

/** App's hook: sends what still waited when the app was closed. */
export function startLeadQuickAdd(): void {
  void outbox.start().catch(() => undefined);
}

clearWhenEnvironmentRemoved((environmentId) => outbox.forget(environmentId));

/** Takes a waiting message back into the box. */
export async function editWaitingQuickAdd(message: WaitingQuickAdd): Promise<void> {
  if (await outbox.takeBack(message.messageId).catch(() => false)) giveBack(message);
  else alert(m(msg("This message is already being sent.")), "");
}

/** The box's files upload to the machine of the lead it shows. */
export function pickQuickAddLead(ref: ScopedThreadRef): void {
  quickAdd.pick(appAtomRegistry, ref);
  if (readDraftAttachments(LEAD_QUICK_ADD_DRAFT).length > 0) {
    restoreDraftAttachments(LEAD_QUICK_ADD_DRAFT, ref.environmentId, []);
  }
}

/** Readies the box's draft and lead before it shows. */
export async function prepareQuickAdd(): Promise<void> {
  await waitForComposerDraftsLoaded().catch(() => undefined);
  const hasDraft =
    readComposerDraft(LEAD_QUICK_ADD_DRAFT).text.trim() !== "" ||
    readDraftAttachments(LEAD_QUICK_ADD_DRAFT).length > 0;
  quickAdd.opened(appAtomRegistry, hasDraft);
  const target = appAtomRegistry.get(quickAdd.targetAtom);
  if (target !== null) pickQuickAddLead(target.ref);
}

/**
 * Stores the message, which is delivered once, now or when the lead's machine is back. Rejects when
 * this device cannot store it; the draft stays.
 */
export async function sendQuickAdd(lead: QuickAddLead): Promise<boolean> {
  const turn = quickAdd.turn(appAtomRegistry, lead.ref, readPreferences().followUpBehavior);
  const text = readComposerDraft(LEAD_QUICK_ADD_DRAFT).text.trim();
  const attachments = readDraftAttachments(LEAD_QUICK_ADD_DRAFT);
  if (turn === null || draftImportsPending(LEAD_QUICK_ADD_DRAFT)) return false;
  if (text === "" && attachments.length === 0) return false;
  const now = new Date();
  const messageId = MessageId.make(randomUUID());
  const { environmentId } = lead.ref;
  uploadHolds.set(
    messageId,
    takeDraftAttachments(LEAD_QUICK_ADD_DRAFT, environmentId, attachments),
  );
  try {
    await outbox.add({
      ...lead.ref,
      ...turn,
      messageId,
      commandId: CommandId.make(randomUUID()),
      leadTitle: lead.title,
      text,
      attachments,
      createdAt: now.toISOString(),
    });
  } catch (error) {
    restoreDraftAttachments(LEAD_QUICK_ADD_DRAFT, environmentId, attachments);
    releaseUploads(messageId);
    throw error;
  }
  clearComposerDraft(LEAD_QUICK_ADD_DRAFT);
  quickAdd.sent(appAtomRegistry, lead.ref, now.getTime());
  return true;
}

/**
 * presentShare's hook: asks where a share goes while there are leads. True or false ends it as
 * presentShare does; "new-chat" and null, without leads, go on there.
 */
export async function offerShareToLead(
  share: ParsedIncomingShare,
  currentThread: ScopedThreadRef | null,
  deps: {
    readonly toThread: (share: ParsedIncomingShare, ref: ScopedThreadRef) => Promise<void>;
    readonly open: () => Promise<void>;
  },
): Promise<boolean | "new-chat" | null> {
  const loadedAtom = Atom.map(workspaceStateAtom, (state) => state.hasLoadedShellSnapshot);
  if (!(await quickAdd.hasLeads(appAtomRegistry, loadedAtom))) return null;
  const choices = [
    { to: "lead" as const, title: m(msg("To a lead")) },
    ...(currentThread === null ? [] : [{ to: "thread" as const, title: m(msg("Current thread")) }]),
    { to: "new-chat" as const, title: m(msg("New chat")) },
  ];
  const picked = await chooseOption(
    m(msg("Add shared content")),
    choices.map(({ title }) => ({ title, selected: false })),
  );
  const choice = choices[picked]?.to;
  if (choice === undefined) return false;
  if (choice === "new-chat") return choice;
  if (choice === "thread" && currentThread !== null) {
    await deps.toThread(share, currentThread);
    return true;
  }
  await prepareQuickAdd();
  const target = appAtomRegistry.get(quickAdd.targetAtom);
  if (target === null) return false;
  if (share.text) {
    const { text } = readComposerDraft(LEAD_QUICK_ADD_DRAFT);
    setComposerDraftText(LEAD_QUICK_ADD_DRAFT, mergeSharedText(text, share.text));
  }
  const { warnings } = await addSharedAttachmentFiles({
    key: LEAD_QUICK_ADD_DRAFT,
    environmentId: target.ref.environmentId,
    fileURLs: share.fileURLs,
  });
  await deps.open();
  if (warnings.length > 0) {
    void showAlert(m(msg("Some shared content was skipped")), warnings.join("\n"));
  }
  return true;
}
