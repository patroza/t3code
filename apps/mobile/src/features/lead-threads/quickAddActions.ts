/** Fork: what the quick add box does. Its text and images are a composer draft of its own. */
import {
  LEAD_QUICK_ADD_DRAFT,
  type QuickAddLead,
} from "@t3tools/client-runtime/state/lead-quick-add";
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import { DEFAULT_FOLLOW_UP_BEHAVIOR } from "../../lib/followUpBehavior";
import { rootNavigationRef, whenRootNavigationReady } from "../../lib/rootNavigation";
import { appAtomRegistry } from "../../state/atom-registry";
import { leadThreads } from "../../state/leadThreads";
import { mobilePreferencesAtom } from "../../state/preferences";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import {
  clearComposerDraftContent,
  ensureComposerDraftsLoaded,
  getComposerDraftSnapshot,
  isComposerDraftEmpty,
  mergeComposerDraftContent,
  scheduleUnusedComposerAttachmentCleanup,
} from "../../state/use-composer-drafts";
import { workspaceStateAtom } from "../../state/workspace";
import type { IncomingShareDraft } from "../sharing/incoming-share-model";

const { quickAdd } = leadThreads;

/** Opens the box over whatever is on screen. */
export function openLeadQuickAdd(): void {
  ensureComposerDraftsLoaded();
  const draft = getComposerDraftSnapshot(LEAD_QUICK_ADD_DRAFT);
  quickAdd.opened(appAtomRegistry, !isComposerDraftEmpty(draft));
  whenRootNavigationReady(() => rootNavigationRef.navigate("LeadQuickAdd"));
}

/**
 * Hands the draft to the thread outbox, which delivers it once, now or when the lead's machine is
 * back. Rejects when this device cannot store it; the draft stays.
 */
export async function sendQuickAdd(lead: QuickAddLead): Promise<boolean> {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  const followUpBehavior =
    (AsyncResult.isSuccess(preferences) ? preferences.value.followUpBehavior : undefined) ??
    DEFAULT_FOLLOW_UP_BEHAVIOR;
  const turn = quickAdd.turn(appAtomRegistry, lead.ref, followUpBehavior);
  const { text, attachments, context } = getComposerDraftSnapshot(LEAD_QUICK_ADD_DRAFT);
  if (turn === null || (text.trim() === "" && attachments.length === 0)) return false;
  const { messageId, commandId, createdAt } = makeQueuedMessageMetadata();
  await enqueueThreadOutboxMessage({
    ...lead.ref,
    ...turn,
    messageId: MessageId.make(messageId),
    commandId: CommandId.make(commandId),
    text: text.trim(),
    attachments,
    context,
    createdAt,
  });
  clearComposerDraftContent(LEAD_QUICK_ADD_DRAFT, { deferAttachmentCleanup: true });
  scheduleUnusedComposerAttachmentCleanup(attachments);
  quickAdd.sent(appAtomRegistry, lead.ref, Date.parse(createdAt));
  return true;
}

// Shares asked about, and those the user wants in a new thread.
const shares = new Map<string, "asked" | "new-thread">();

/**
 * presentPendingIncomingShare's hook: asks whether a share goes to a lead, and moves it into the
 * box if so. False leaves it to the new thread's draft, as without leads.
 */
export function offerShareToLead(
  share: IncomingShareDraft | undefined,
  deps: { readonly consume: (shareId: string) => Promise<void>; readonly present: () => void },
): boolean {
  // An interrupted import can only finish in the project it reserved.
  if (share === undefined || share.destination) return false;
  const known = shares.get(share.id);
  if (known !== undefined) return known === "asked";
  shares.set(share.id, "asked");
  void askForLead(share, deps.consume)
    .catch((error: unknown) => {
      console.warn("[lead-quick-add] could not take a share", error);
      return false;
    })
    .then((taken) => {
      if (taken) {
        // The same content shared again later has the same id.
        shares.delete(share.id);
        return;
      }
      shares.set(share.id, "new-thread");
      deps.present();
    });
  return true;
}

async function askForLead(
  share: IncomingShareDraft,
  consume: (shareId: string) => Promise<void>,
): Promise<boolean> {
  const loadedAtom = Atom.map(workspaceStateAtom, (state) => state.hasLoadedShellSnapshot);
  if (!(await quickAdd.hasLeads(appAtomRegistry, loadedAtom))) return false;
  const m = await getMessages();
  const toLead = await new Promise<boolean>((resolve) =>
    Dialog.alert(
      m(msg("Add shared content")),
      undefined,
      [
        { text: m(msg("New thread")), onPress: () => resolve(false) },
        { text: m(msg("To a lead")), onPress: () => resolve(true) },
      ],
      { cancelable: false },
    ),
  );
  if (!toLead) return false;
  // The draft remembers the share's id, so a crash before `consume` does not add it twice.
  await mergeComposerDraftContent(LEAD_QUICK_ADD_DRAFT, {
    text: share.text,
    attachments: share.attachments,
    sourceShareId: share.id,
  });
  await consume(share.id);
  openLeadQuickAdd();
  if (share.warnings.length > 0) {
    Dialog.alert(m(msg("Some shared content was skipped")), share.warnings.join("\n"));
  }
  return true;
}
