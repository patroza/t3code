import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { QuickAddLead } from "@t3tools/client-runtime/state/lead-quick-add";
import { T, useGT, useMessages } from "gt-react";
import { ImagePlusIcon, SendIcon, XIcon, ZapIcon } from "lucide-react";
import { type KeyboardEvent, type RefObject, useEffect, useRef, useState } from "react";

import { composerSubmissionIntentForKey } from "../../composer-logic";
import {
  composerDraftHasUserContent,
  useComposerDraftStore,
  useComposerThreadDraft,
} from "../../composerDraftStore";
import { useClientSettings } from "../../hooks/useSettings";
import {
  useHasSoftwareKeyboard,
  useSoftwareKeyboardOpen,
} from "../../hooks/useSoftwareKeyboardOpen";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { registerCommands } from "../../shortcuts/dispatcher";
import { leadThreads } from "../../state/leadThreads";
import { environmentPresentations } from "../../state/presentation";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import {
  addQuickAddImages,
  closeLeadQuickAdd,
  openLeadQuickAdd,
  QUICK_ADD_DRAFT,
  quickAddOpenAtom,
  quickAddOpener,
  removeQuickAddImage,
  sendQuickAdd,
} from "./leadQuickAdd";

const { quickAdd } = leadThreads;
const leadLabel = ({ title, machine }: QuickAddLead) =>
  machine === null ? title : `${title} · ${machine}`;

/** In front of the sidebar's project buttons: one tap to the box, also without a keyboard. */
export function LeadQuickAddButton() {
  const gt = useGT();
  const shown = useAtomValue(quickAdd.leadsAtom, (leads) => leads.length > 0);
  if (!shown) return null;
  const label = gt`Quick add to a lead`;
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={label}
          data-testid="lead-quick-add"
          onClick={() => openLeadQuickAdd()}
        />
      }
    >
      <ZapIcon />
    </SharedTooltipTrigger>
  );
}

/** __root's hook: the box, over any page, and its shortcut. */
export function LeadQuickAddHost() {
  const open = useAtomValue(quickAddOpenAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the box's shortcut with the app-wide key listener while mounted
  useEffect(
    () =>
      registerCommands({
        "lead.quickAdd": (event) => {
          if (event.repeat) return;
          if (!openLeadQuickAdd()) return false;
          event.preventDefault();
          event.stopPropagation();
        },
      }),
    [],
  );
  const textRef = useRef<HTMLTextAreaElement>(null);
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : closeLeadQuickAdd())}>
      <DialogPopup initialFocus={textRef} finalFocus={() => quickAddOpener() ?? true}>
        <QuickAddBox textRef={textRef} />
      </DialogPopup>
    </Dialog>
  );
}

function QuickAddBox({ textRef }: { textRef: RefObject<HTMLTextAreaElement | null> }) {
  const gt = useGT();
  const m = useMessages();
  const leads = useAtomValue(quickAdd.leadsAtom);
  const target = useAtomValue(quickAdd.targetAtom);
  const draft = useComposerThreadDraft(QUICK_ADD_DRAFT);
  const sendShortcut = useClientSettings((settings) => settings.sendShortcut);
  const isSoftwareKeyboardOpen = useSoftwareKeyboardOpen();
  const hasSoftwareKeyboard = useHasSoftwareKeyboard();
  const fileRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(0);
  const [sending, setSending] = useState(false);
  const canSend =
    target !== null && preparing === 0 && !sending && composerDraftHasUserContent(draft);

  const addFiles = async (files: ReadonlyArray<File>) => {
    if (files.length === 0) return;
    setError(null);
    setPreparing((count) => count + 1);
    const problem = await addQuickAddImages(files, m).catch(
      () => gt`The images could not be added. Try again.`,
    );
    setPreparing((count) => count - 1);
    setError(problem);
  };

  const send = async () => {
    if (!canSend) return;
    setSending(true);
    setError(null);
    const sent = await sendQuickAdd(target).catch((cause: unknown) => {
      console.error("[lead-quick-add] could not store a message", cause);
      return false;
    });
    setSending(false);
    if (!sent) {
      setError(gt`This device could not keep the message. Your text is still here.`);
      return;
    }
    closeLeadQuickAdd();
    const phase = appAtomRegistry.get(
      environmentPresentations.connectionPhaseAtom(target.ref.environmentId),
    );
    toastManager.add(
      phase === "connected"
        ? { type: "success", title: gt`Sent to ${{ lead: target.title }}`, timeout: 2_500 }
        : {
            type: "info",
            title: gt`Saved for ${{ lead: target.title }}`,
            description: gt`It is sent once its machine is connected.`,
          },
    );
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const intent = composerSubmissionIntentForKey({
      event: event.nativeEvent,
      keybindings: [],
      context: {},
      isSoftwareKeyboardOpen,
      hasSoftwareKeyboard,
      isDraftThread: false,
      sendShortcut,
      prompt: draft.prompt,
    });
    if (intent === null) return;
    event.preventDefault();
    void send();
  };

  return (
    <div
      className="contents"
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault();
        void addFiles([...event.dataTransfer.files]);
      }}
    >
      <DialogHeader>
        <DialogTitle>
          <T>Quick add</T>
        </DialogTitle>
      </DialogHeader>
      <DialogPanel>
        <Textarea
          ref={textRef}
          rows={4}
          aria-label={gt`Message to the lead`}
          placeholder={gt`A thought, a task, a screenshot…`}
          value={draft.prompt}
          onChange={(event) =>
            useComposerDraftStore.getState().setPrompt(QUICK_ADD_DRAFT, event.currentTarget.value)
          }
          onKeyDown={onKeyDown}
          onPaste={(event) => {
            const files = [...event.clipboardData.files];
            // Copied from an office app, text brings a picture of itself along.
            if (files.length === 0 || event.clipboardData.types.includes("text/plain")) return;
            event.preventDefault();
            void addFiles(files);
          }}
        />
        {draft.images.length === 0 ? null : (
          <ul className="flex flex-wrap gap-2" aria-label={gt`Images`}>
            {draft.images.map((image) => (
              <li key={image.id} className="relative">
                <img
                  src={image.previewUrl}
                  alt={image.name}
                  className="size-16 rounded-lg border border-border object-cover"
                />
                <Button
                  size="icon-xs"
                  variant="secondary"
                  className="absolute -end-1.5 -top-1.5"
                  aria-label={gt`Remove ${{ name: image.name }}`}
                  onClick={() => removeQuickAddImage(image.id)}
                >
                  <XIcon />
                </Button>
              </li>
            ))}
          </ul>
        )}
        {error === null ? null : (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </DialogPanel>
      <DialogFooter className="flex-row items-center">
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(event) => {
            const files = [...(event.currentTarget.files ?? [])];
            event.currentTarget.value = "";
            void addFiles(files);
          }}
        />
        <Button
          size="icon"
          variant="ghost"
          aria-label={gt`Add images`}
          onClick={() => fileRef.current?.click()}
        >
          <ImagePlusIcon />
        </Button>
        {leads.length === 1 && target !== null ? (
          <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground" dir="auto">
            {leadLabel(target)}
          </span>
        ) : (
          <Select
            value={target === null ? null : threadKey(target.ref)}
            onValueChange={(key) => {
              const lead = leads.find((candidate) => threadKey(candidate.ref) === key);
              if (lead) quickAdd.pick(appAtomRegistry, lead.ref);
            }}
          >
            <SelectTrigger aria-label={gt`Lead`} className="min-w-0 flex-1">
              <SelectValue>{target === null ? gt`Pick a lead` : leadLabel(target)}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {leads.map((lead) => (
                <SelectItem
                  key={threadKey(lead.ref)}
                  value={threadKey(lead.ref)}
                  label={leadLabel(lead)}
                >
                  <span dir="auto">{leadLabel(lead)}</span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        )}
        <Button disabled={!canSend} onClick={() => void send()}>
          <SendIcon />
          <T context="verb, sends the message">Send</T>
        </Button>
      </DialogFooter>
    </div>
  );
}
