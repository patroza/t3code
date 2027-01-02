import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  LEAD_QUICK_ADD_DRAFT,
  type QuickAddLead,
} from "@t3tools/client-runtime/state/lead-quick-add";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import { T3UIKit } from "app-t3uikit";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import { renderRoot, Text, View, ViewController } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import {
  addPastedImages,
  pickDraftAttachments,
  previewDraftAttachments,
  removeDraftAttachment,
  useDraftAttachments,
  useDraftImportsPending,
} from "../../state/composerAttachments.ts";
import {
  composerDraftsAtom,
  readComposerDraft,
  setComposerDraftText,
} from "../../state/composerDrafts.ts";
import { leadThreads } from "../../state/leadThreads.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { ComposerEditor, type ComposerEditorHandle } from "../../ui/ComposerEditor.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import type { ChipButton } from "../../ui/MenuChips.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { AttachmentStrip } from "../thread/AttachmentStrip.tsx";
import {
  editWaitingQuickAdd,
  pickQuickAddLead,
  prepareQuickAdd,
  sendQuickAdd,
  waitingQuickAddsAtom,
} from "./quickAddActions.ts";

const { quickAdd } = leadThreads;
const leadLabel = ({ title, machine }: QuickAddLead) =>
  machine === null ? title : `${title} · ${machine}`;

const sessionAtom = Atom.make<number | null>(null).pipe(Atom.keepAlive);
let sheet: ViewController | undefined;
let native: T3UIKit | undefined;
let sessions = 0;
const uikit = () => (native ??= new T3UIKit());

/** Opens the box over whatever is on screen. */
export async function openLeadQuickAdd(): Promise<void> {
  await prepareQuickAdd();
  const session = ++sessions;
  appAtomRegistry.set(sessionAtom, session);
  if (sheet === undefined) {
    sheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SheetHost />
      </RegistryContext.Provider>,
      sheet,
    );
  }
  uikit().presentSheet(
    sheet,
    mNow(msg("Quick add")),
    "",
    true,
    () => {},
    () => {
      if (appAtomRegistry.get(sessionAtom) === session) appAtomRegistry.set(sessionAtom, null);
    },
  );
}

/** useProjectShortcutChips' first chip, while there is a lead. It counts what still waits. */
export function useLeadQuickAddChip(): ChipButton | null {
  const m = useMessages();
  const hasLeads = useAtomValue(quickAdd.leadsAtom, (leads) => leads.length > 0);
  const waiting = useAtomValue(waitingQuickAddsAtom, (messages) => messages.length);
  return useMemo(
    () =>
      !hasLeads && waiting === 0
        ? null
        : {
            id: "lead-quick-add",
            label:
              waiting === 0
                ? m(msg("Quick add"))
                : m(msg`Quick add, ${{ count: waiting }} waiting`),
            icon: "bolt.circle",
            onPress: () => void openLeadQuickAdd(),
          },
    [hasLeads, waiting, m],
  );
}

function SheetHost() {
  const session = useAtomValue(sessionAtom);
  return session === null ? null : <QuickAddBox key={session} session={session} />;
}

function QuickAddBox({ session }: { readonly session: number }) {
  const m = useMessages();
  const theme = useTheme();
  const leads = useAtomValue(quickAdd.leadsAtom);
  const target = useAtomValue(quickAdd.targetAtom);
  const connected = useAtomValue(quickAdd.targetConnectedAtom);
  const waiting = useAtomValue(waitingQuickAddsAtom);
  const text = useAtomValue(
    composerDraftsAtom,
    (drafts) => drafts[LEAD_QUICK_ADD_DRAFT]?.text ?? "",
  );
  const attachments = useDraftAttachments(LEAD_QUICK_ADD_DRAFT);
  const importing = useDraftImportsPending(LEAD_QUICK_ADD_DRAFT);
  const editor = useRef<ComposerEditorHandle | null>(null);
  const typed = useRef(text);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canSend =
    target !== null && !sending && !importing && (text.trim() !== "" || attachments.length > 0);

  // The native editor owns its text, so a message given back to the draft has to be put there.
  useEffect(() => {
    if (typed.current === text) return;
    typed.current = text;
    editor.current?.setDocument(
      { text, selectionStart: text.length, selectionEnd: text.length },
      [],
    );
  }, [text]);

  const send = async () => {
    if (!canSend) return;
    setSending(true);
    setError(null);
    const sent = await sendQuickAdd(target).catch(() => false);
    setSending(false);
    if (!sent) {
      setError(m(msg("This device could not keep the message. Your text is still here.")));
      return;
    }
    if (appAtomRegistry.get(sessionAtom) !== session) return;
    appAtomRegistry.set(sessionAtom, null);
    uikit().dismissSheet();
  };

  return (
    <ScrollPage
      lazy
      gap={12}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      <View key="lead" layout={{ minHeight: leads.length > 1 ? 44 : 20, justifyContent: "center" }}>
        <Text fontSize={15} color={theme.secondary} numberOfLines={1}>
          {target === null
            ? m(msg("Pick a lead"))
            : leads.length > 1
              ? `${leadLabel(target)} ▾`
              : leadLabel(target)}
        </Text>
        {leads.length > 1 || target === null ? (
          <MenuOverlay
            accessibilityTitle={m(msg("Pick a lead"))}
            items={leads.map((lead) => ({
              id: threadKey(lead.ref),
              title: lead.title,
              subtitle: lead.machine ?? "",
              group: "",
              on: target !== null && threadKey(target.ref) === threadKey(lead.ref),
            }))}
            onSelect={(key) => {
              const lead = leads.find((candidate) => threadKey(candidate.ref) === key);
              if (lead) pickQuickAddLead(lead.ref);
            }}
          />
        ) : null}
      </View>
      <View
        key="text"
        layout={{ padding: 12 }}
        style={{ background: theme.groupedCard, cornerRadius: 16 }}
      >
        <ComposerEditor
          layout={{ height: 120 }}
          style={{}}
          placeholder={m(msg("A thought, a task, a screenshot…"))}
          textColor={theme.foreground}
          placeholderColor={theme.muted}
          fontSize={16}
          lineHeight={22}
          contentInsetVertical={0}
          editable={!sending}
          scrollEnabled
          enterBehavior="newline"
          submitTitle={m(msg({ context: "verb, sends the message" })`Send`)}
          alternateSubmitTitle={m(msg({ context: "verb, sends the message" })`Send`)}
          textPasteThresholdBytes={0}
          maxInputChars={PROVIDER_SEND_TURN_MAX_INPUT_CHARS}
          onAttach={(handle) => {
            editor.current = handle;
            const saved = readComposerDraft(LEAD_QUICK_ADD_DRAFT).text;
            typed.current = saved;
            handle.setDocument(
              { text: saved, selectionStart: saved.length, selectionEnd: saved.length },
              [],
            );
            handle.focus();
            return () => {
              if (editor.current === handle) editor.current = null;
            };
          }}
          onChange={(state) => {
            typed.current = state.text;
            setComposerDraftText(LEAD_QUICK_ADD_DRAFT, state.text);
          }}
          onSelectionChange={() => {}}
          onSubmit={() => void send()}
          onPasteImages={(fileURLs, loading, providerFailed) => {
            if (target === null || loading || (fileURLs.length === 0 && !providerFailed)) return;
            void addPastedImages({
              key: LEAD_QUICK_ADD_DRAFT,
              environmentId: target.ref.environmentId,
              existingCount: 0,
              fileURLs,
              providerFailed,
              onFailure: () => {},
            });
          }}
        />
      </View>
      {target === null ? null : (
        <AttachmentStrip
          key="attachments"
          environmentId={target.ref.environmentId}
          attachments={attachments}
          queued={[]}
          enabled={!sending}
          onRemove={(id) =>
            removeDraftAttachment(LEAD_QUICK_ADD_DRAFT, target.ref.environmentId, id)
          }
          onRemoveQueued={() => {}}
          onPreview={(id) => void previewDraftAttachments(attachments, id)}
          onPreviewQueued={() => {}}
        />
      )}
      {target === null || connected ? null : (
        <Text key="offline" fontSize={13} color={theme.muted}>
          {m(msg("Not connected. The message is sent once its machine is."))}
        </Text>
      )}
      {error === null ? null : (
        <Text key="error" fontSize={13} color={theme.danger}>
          {error}
        </Text>
      )}
      <View
        key="actions"
        layout={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}
      >
        <Button
          label={m(msg("Add images"))}
          icon="plus"
          compact
          disabled={target === null || sending}
          onPress={() => {
            if (target === null) return;
            void pickDraftAttachments({
              key: LEAD_QUICK_ADD_DRAFT,
              environmentId: target.ref.environmentId,
              source: "media",
              readExistingCount: () => 0,
            });
          }}
        />
        <Button
          label={m(msg({ context: "verb, sends the message" })`Send`)}
          icon="arrow.up"
          tone="primary"
          compact
          disabled={!canSend}
          onPress={() => void send()}
        />
      </View>
      {waiting.map((message) => (
        <View
          key={message.messageId}
          layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}
        >
          <View layout={{ flex: 1, gap: 2 }}>
            <Text fontSize={13} color={theme.muted} numberOfLines={1}>
              {m(msg`Waiting for ${{ lead: message.leadTitle }}`)}
            </Text>
            <Text fontSize={15} color={theme.foreground} numberOfLines={2}>
              {message.text || message.attachments.map(({ name }) => name).join(", ")}
            </Text>
          </View>
          <Button
            label={m(msg({ context: "verb, changes a message" })`Edit`)}
            tone="text"
            compact
            onPress={() => void editWaitingQuickAdd(message)}
          />
        </View>
      ))}
    </ScrollPage>
  );
}
