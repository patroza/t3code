/** Fork: what the quick add box does. Its text and images live in the composer drafts' store. */
import {
  LEAD_QUICK_ADD_DRAFT,
  type QuickAddLead,
} from "@t3tools/client-runtime/state/lead-quick-add";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import * as Atom from "effect/reactivity/Atom";
import { type M, msg } from "gt-react";

import { getCommandPaletteOpener } from "../../commandPaletteStore";
import {
  composerDraftHasUserContent,
  DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { getClientSettings } from "../../hooks/useSettings";
import { readResizeImageAttachments } from "../../hooks/useResizeImageAttachments";
import { prepareImageForAttachment } from "../../lib/imageCompression";
import { newMessageId, randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { leadThreads } from "../../state/leadThreads";
import { enqueueWebOutboxMessage } from "../../state/threadOutboxFork";
import {
  classifyComposerAttachmentFile,
  normalizeComposerImageFileMimeType,
} from "../chat/composerAttachmentFiles";
import { serializeComposerImages } from "../chat/composerImagePersistence";

export const QUICK_ADD_DRAFT = DraftId.make(LEAD_QUICK_ADD_DRAFT);

const { quickAdd } = leadThreads;

export const quickAddOpenAtom = Atom.make(false).pipe(Atom.keepAlive);

let opener: HTMLElement | null = null;
/** Where the focus goes back to when the box closes. */
export const quickAddOpener = () => (opener?.isConnected ? opener : null);

const readDraft = () => useComposerDraftStore.getState().getComposerDraft(QUICK_ADD_DRAFT);

/** Opens the box over whatever is on screen. False when there is no lead to send to. */
export function openLeadQuickAdd(): boolean {
  if (appAtomRegistry.get(quickAdd.leadsAtom).length === 0) return false;
  if (appAtomRegistry.get(quickAddOpenAtom)) return true;
  quickAdd.opened(appAtomRegistry, composerDraftHasUserContent(readDraft()));
  const focused = document.activeElement;
  opener = getCommandPaletteOpener() ?? (focused instanceof HTMLElement ? focused : null);
  appAtomRegistry.set(quickAddOpenAtom, true);
  return true;
}

export const closeLeadQuickAdd = () => appAtomRegistry.set(quickAddOpenAtom, false);

// Images are saved with the text, so a reload brings both back.
async function saveImages() {
  const store = useComposerDraftStore.getState();
  const draft = readDraft();
  if (!draft?.images.length) return store.clearPersistedAttachments(QUICK_ADD_DRAFT);
  const saved = await serializeComposerImages(draft.images, draft.persistedAttachments);
  await store.syncPersistedAttachments(QUICK_ADD_DRAFT, saved);
}

/** Adds what are images among `files`; resolves to what the user should know, or null. */
export async function addQuickAddImages(files: ReadonlyArray<File>, m: M): Promise<string | null> {
  let problem: string | null = null;
  for (const file of files) {
    if (classifyComposerAttachmentFile(file) !== "image") {
      problem = m(msg("Only text and images can be added here."));
      continue;
    }
    const result = await prepareImageForAttachment(
      normalizeComposerImageFileMimeType(file),
      PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
      { resize: readResizeImageAttachments() },
    ).catch(() => ({ ok: false, reason: "unreadable" }) as const);
    if (!result.ok) {
      problem =
        result.reason === "unreadable"
          ? m(msg`'${{ name: file.name }}' could not be read as an image.`)
          : m(msg`'${{ name: file.name }}' is too large to attach, even after compression.`);
      continue;
    }
    useComposerDraftStore.getState().addImages(
      QUICK_ADD_DRAFT,
      [
        {
          type: "image",
          id: randomUUID(),
          name: result.file.name.trim() || "image",
          mimeType: result.file.type,
          sizeBytes: result.file.size,
          previewUrl: URL.createObjectURL(result.file),
          file: result.file,
        },
      ],
      {
        onCapacityExceeded: () => {
          problem = m(
            msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} files per message.`,
          );
        },
      },
    );
  }
  await saveImages();
  return problem;
}

export function removeQuickAddImage(imageId: string) {
  useComposerDraftStore.getState().removeImage(QUICK_ADD_DRAFT, imageId);
  void saveImages();
}

/**
 * Hands the draft to the message outbox, which delivers it once, now or when the lead's machine is
 * back. Rejects when this browser cannot store it; the draft stays.
 */
export async function sendQuickAdd(lead: QuickAddLead): Promise<boolean> {
  const draft = readDraft();
  const turn = quickAdd.turn(appAtomRegistry, lead.ref, getClientSettings().followUpBehavior);
  if (turn === null || !draft || !composerDraftHasUserContent(draft)) return false;
  const { prompt, images } = draft;
  const text = prompt.trim();
  const now = new Date();
  await enqueueWebOutboxMessage({
    ...lead.ref,
    messageId: newMessageId(),
    text: text || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
    draftText: text,
    attachments: images.map(({ id, type, name, mimeType, sizeBytes, file, source }) => ({
      id,
      type,
      name,
      mimeType,
      sizeBytes,
      blob: file,
      ...(source ? { imageSource: source } : {}),
    })),
    ...turn,
    titleSeed: text || images[0]?.name || lead.title,
    createdAt: now.toISOString(),
  });
  useComposerDraftStore.getState().clearComposerContent(QUICK_ADD_DRAFT);
  quickAdd.sent(appAtomRegistry, lead.ref, now.getTime());
  return true;
}
