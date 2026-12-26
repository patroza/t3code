import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  LEAD_QUICK_ADD_DRAFT,
  type QuickAddLead,
} from "@t3tools/client-runtime/state/lead-quick-add";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { ComposerAttachmentStrip } from "../../components/ComposerAttachmentStrip";
import { ComposerEditor } from "../../components/ComposerEditor";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { KeyboardSheetBody } from "../../components/ui/KeyboardSheetBody";
import { Menu } from "../../components/ui/Menu";
import { Sheet } from "../../components/ui/Sheet";
import { appAtomRegistry } from "../../state/atom-registry";
import { leadThreads } from "../../state/leadThreads";
import { serverEnvironment } from "../../state/server";
import { useComposerAttachmentActions } from "../../state/use-composer-attachment-actions";
import {
  composerDraftsLoadedAtom,
  isComposerDraftEmpty,
  removeComposerDraftAttachment,
  setComposerDraftText,
  useComposerDraft,
} from "../../state/use-composer-drafts";
import { ComposerAttachmentButton } from "../threads/ComposerAttachmentButton";
import { openLeadQuickAdd, quickAddOpenAtom, sendQuickAdd } from "./quickAddActions";

const { quickAdd } = leadThreads;
const leadLabel = ({ title, machine }: QuickAddLead) =>
  machine === null ? title : `${title} · ${machine}`;

export const useHasLeads = () => useAtomValue(quickAdd.leadsAtom, (leads) => leads.length > 0);

/** In front of the project buttons above the thread list. */
export function LeadQuickAddButton() {
  const gt = useGT();
  return (
    <Pressable
      testID="lead-quick-add"
      accessibilityRole="button"
      accessibilityLabel={gt`Quick add to a lead`}
      className="size-11 items-center justify-center rounded-2xl bg-subtle active:opacity-70"
      onPress={openLeadQuickAdd}
    >
      <SymbolView name="bolt.circle" size={24} tintColorClassName="accent-icon" />
    </Pressable>
  );
}

/** App's hook: the box, over any screen. */
export function LeadQuickAddHost() {
  const open = useAtomValue(quickAddOpenAtom);
  const loaded = useAtomValue(composerDraftsLoadedAtom);
  return open && loaded ? <QuickAddSheet /> : null;
}

function QuickAddSheet() {
  const gt = useGT();
  const leads = useAtomValue(quickAdd.leadsAtom);
  const target = useAtomValue(quickAdd.targetAtom);
  const draft = useComposerDraft(LEAD_QUICK_ADD_DRAFT);
  const serverConfig = useAtomValue(
    serverEnvironment.configValueAtom(target?.ref.environmentId ?? null),
  );
  const connected = useAtomValue(quickAdd.targetConnectedAtom);
  const attach = useComposerAttachmentActions({ draftKey: LEAD_QUICK_ADD_DRAFT, serverConfig });
  const [open, setOpen] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canSend = target !== null && !sending && !isComposerDraftEmpty(draft);

  const send = async () => {
    if (!canSend) return;
    setSending(true);
    setError(null);
    const sent = await sendQuickAdd(target).catch((cause: unknown) => {
      console.warn("[lead-quick-add] could not store a message", cause);
      return false;
    });
    setSending(false);
    if (sent) setOpen(false);
    else setError(gt`This device could not keep the message. Your text is still here.`);
  };

  return (
    <Sheet
      title={gt`Quick add`}
      open={open}
      onClose={() => appAtomRegistry.set(quickAddOpenAtom, false)}
    >
      <KeyboardSheetBody
        toolbar={
          <>
            <ComposerAttachmentButton onPickMedia={attach.onPickDraftMedia}>
              <ControlPill accessibilityLabel={gt`Add images`} icon="plus" />
            </ComposerAttachmentButton>
            <View className="flex-1" />
            <ControlPill
              accessibilityLabel={gt({ context: "verb, sends the message" })`Send`}
              icon="arrow.up"
              label={gt({ context: "verb, sends the message" })`Send`}
              variant="primary"
              disabled={!canSend}
              onPress={() => void send()}
            />
          </>
        }
      >
        <View className="min-h-0 flex-1 gap-3">
          {leads.length === 1 && target !== null ? (
            <Text textRole="footnote" numberOfLines={1} className="px-1 text-foreground-muted">
              {leadLabel(target)}
            </Text>
          ) : (
            <Menu
              accessible
              accessibilityRole="button"
              accessibilityLabel={gt`Pick a lead`}
              actions={leads.map((lead) => ({
                id: threadKey(lead.ref),
                title: leadLabel(lead),
                state:
                  target !== null && threadKey(target.ref) === threadKey(lead.ref) ? "on" : "off",
              }))}
              onPressAction={({ nativeEvent }) => {
                const lead = leads.find((entry) => threadKey(entry.ref) === nativeEvent.event);
                if (lead) quickAdd.pick(appAtomRegistry, lead.ref);
              }}
            >
              <ControlPill
                variant="pill"
                icon="chevron.down"
                label={target === null ? gt`Pick a lead` : leadLabel(target)}
              />
            </Menu>
          )}
          <ComposerEditor
            autoFocus
            multiline
            scrollEnabled
            draftKey={LEAD_QUICK_ADD_DRAFT}
            value={draft.text}
            placeholder={gt`A thought, a task, a screenshot…`}
            onChangeText={(text) => setComposerDraftText(LEAD_QUICK_ADD_DRAFT, text)}
            onPasteImages={attach.onNativePasteImages}
            style={{ flex: 1, minHeight: 96 }}
          />
          <ComposerAttachmentStrip
            attachments={draft.attachments}
            imageSize={60}
            removeButtonPlacement="gutter"
            onRemove={(id) => removeComposerDraftAttachment(LEAD_QUICK_ADD_DRAFT, id)}
          />
          {target === null || connected ? null : (
            <Text textRole="footnote" className="px-1 text-foreground-muted">
              {gt`Not connected. The message is sent once its machine is.`}
            </Text>
          )}
          {error === null ? null : (
            <Text textRole="footnote" className="px-1 text-danger-foreground">
              {error}
            </Text>
          )}
        </View>
      </KeyboardSheetBody>
    </Sheet>
  );
}
