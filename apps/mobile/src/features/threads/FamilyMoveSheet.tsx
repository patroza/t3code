/** Fork: "Continue on another machine" for a thread with threads under it. */
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  type FamilyMoveProject,
  type FamilyMoveRow,
  type FamilyMoveSession,
  type FamilyMoveView,
  familyMovePage,
  familyText,
} from "@t3tools/client-runtime/state/family-move";
import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { msg, useMessages } from "gt-react-native";
import { use, useEffect, useRef, useState } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { Progress } from "../../components/ui/Progress";
import { RowPressable } from "../../components/ui/RowPressable";
import { cn } from "../../lib/cn";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { familyMoves } from "../../state/familyMove";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import { SettingsSection } from "../settings/components/SettingsSection";
import { useHandoffProject } from "./useHandoffProject";

type Choose = Extract<FamilyMoveView, { kind: "choose" }>;
type Progressing = Extract<FamilyMoveView, { kind: "progress" }>;

const NO_ROWS: ReadonlyArray<FamilyMoveRow> = [];
// Android's sheet holds on to its first list, and cannot be dragged once that is gone.
const KEEPS_LIST = Platform.OS === "android";

/** The body of the sheet. `onTitle` hears what its bar should say. */
export function FamilyMoveSheet({
  keepsList = KEEPS_LIST,
  ...props
}: {
  readonly keepsList?: boolean;
  readonly threadRef: ScopedThreadRef;
  readonly suggested?: Parameters<typeof familyMoves.open>[1];
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const registry = use(RegistryContext);
  const insets = useSafeAreaInsets();
  const [session] = useState(() => familyMoves.open(props.threadRef, props.suggested));
  const view = useAtomValue(session.viewAtom);
  const { kind } = view;
  const [shown, setShown] = useState(() => familyMovePage(null, view));
  const next = familyMovePage(shown, view);
  if (next !== shown) setShown(next);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notes that it is on screen, and what the user saw first
  useEffect(() => {
    session.remember(registry, kind);
  }, [kind, registry, session]);
  const confirm = view.kind === "progress" ? view.confirm : null;
  const page = confirm === null ? `${next.page}` : `${next.page}-confirm`;
  const listRef = useRef<LegendListRef>(null);
  const atPage = useRef(page);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the native list, which outlives its pages on Android
  useEffect(() => {
    if (atPage.current === page) return;
    atPage.current = page;
    if (keepsList) void listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [keepsList, page]);
  const isList = view.kind !== "loading" && confirm === null;
  // Rows that come in with a new header lie over its choices until it has its height.
  const header = `${page}-${kind}`;
  const [laidOut, setLaidOut] = useState<string | null>(null);
  const showsRows = isList && laidOut === header;
  return (
    <View className="flex-1" testID="family-move-sheet">
      <LegendList
        ref={listRef}
        key={keepsList ? undefined : page}
        renderScrollComponent={NativeScrollView}
        // Or Android's sheet takes every drag down, however far the list has scrolled.
        nestedScrollEnabled
        className="flex-1"
        // iOS draws its bar over the list. Android's is above it.
        contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
        accessibilityLabel={m(msg("What moves where"))}
        contentContainerClassName="px-5 pt-4 pb-4"
        data={showsRows ? view.rows : NO_ROWS}
        keyExtractor={(row) => row.key}
        estimatedItemSize={56}
        recycleItems={false}
        renderItem={({ item }) => (
          <TreeRow
            row={item}
            showsMark={view.kind === "progress"}
            onToggle={() => session.toggle(registry, item.key)}
            onRetry={() => void session.retry(registry, item.key)}
          />
        )}
        ListHeaderComponent={
          <View key={header} onLayout={() => setLaidOut(header)}>
            {view.kind === "loading" ? (
              <Text className="text-sm text-foreground-muted">
                {m(msg("Asking linked machines…"))}
              </Text>
            ) : view.kind === "choose" ? (
              <ChooseHeader view={view} session={session} />
            ) : confirm !== null ? (
              <ConfirmCut confirm={confirm} session={session} />
            ) : (
              <ProgressHeader view={view} />
            )}
          </View>
        }
        ListFooterComponent={
          showsRows ? <Notes view={view} /> : <View style={{ height: insets.bottom }} />
        }
      />
      {!isList ? null : (
        <View
          className="gap-2 border-t border-border px-5 pt-3"
          style={{ paddingBottom: Math.max(insets.bottom, 16) }}
        >
          {view.kind === "choose" ? (
            <Button
              fullWidth
              tone="primary"
              label={familyText(view.action.label, m)}
              loading={view.starting}
              disabled={!view.action.enabled}
              onPress={() => void session.start(registry)}
            />
          ) : (
            <>
              {view.start === null ? null : (
                <Button
                  fullWidth
                  label={familyText(view.start, m)}
                  onPress={() => void session.startRest(registry)}
                />
              )}
              {view.cut === null ? null : (
                <Button
                  fullWidth
                  label={familyText(view.cut, m)}
                  onPress={() => session.askCut(registry, true)}
                />
              )}
              {view.stop === null ? null : (
                <Button
                  fullWidth
                  label={familyText(view.stop, m)}
                  onPress={() => void session.stop(registry)}
                />
              )}
              {view.again === null ? null : (
                <Button
                  fullWidth
                  label={familyText(view.again, m)}
                  onPress={() => session.chooseAgain(registry)}
                />
              )}
              <Button fullWidth tone="primary" label={m(msg("Close"))} onPress={props.onClose} />
            </>
          )}
        </View>
      )}
    </View>
  );
}

/** Before the turns that still run are ended: what is lost. */
function ConfirmCut({
  confirm,
  session,
}: {
  readonly confirm: NonNullable<Progressing["confirm"]>;
  readonly session: FamilyMoveSession;
}) {
  const m = useMessages();
  const registry = use(RegistryContext);
  return (
    <View className="gap-3">
      <Text accessibilityRole="header" className="text-lg font-t3-bold text-foreground">
        {familyText(confirm.title, m)}
      </Text>
      <Text className="text-sm leading-normal text-foreground">{familyText(confirm.text, m)}</Text>
      <Button
        fullWidth
        tone="danger"
        label={familyText(confirm.cut, m)}
        onPress={() => void session.cut(registry)}
      />
      <Button
        fullWidth
        label={familyText(confirm.keep, m)}
        onPress={() => session.askCut(registry, false)}
      />
    </View>
  );
}

function ChooseHeader({
  view,
  session,
}: {
  readonly view: Choose;
  readonly session: FamilyMoveSession;
}) {
  const m = useMessages();
  const registry = use(RegistryContext);
  const destination = view.destination?.environmentId;
  return (
    <View className="gap-4 pb-3">
      <Text className="text-sm leading-normal text-foreground-secondary">
        {m(
          msg(
            "Threads move with their conversation and their code, including uncommitted changes. The copies left behind become read-only.",
          ),
        )}
      </Text>
      {view.destinations.length === 0 ? (
        <Text className="text-sm text-foreground-muted">
          {m(msg("This machine has no linked machines. Link one in Settings on desktop or web."))}
        </Text>
      ) : (
        <SettingsSection title={m(msg("Move to"))}>
          {view.destinations.map(({ environmentId, label }, index) => (
            <ListChoiceRow
              key={environmentId}
              label={label}
              selected={environmentId === destination}
              separated={index > 0}
              onPress={() => session.setDestination(registry, environmentId)}
            />
          ))}
        </SettingsSection>
      )}
      <SettingsSection title={m(msg("What moves"))}>
        {view.choices.map(({ id, label, count, selected }, index) => (
          <ListChoiceRow
            key={id}
            label={familyText(label, m)}
            {...(count === null ? {} : { description: familyText(count, m) })}
            selected={selected}
            separated={index > 0}
            onPress={() => session.setChoice(registry, id)}
          />
        ))}
      </SettingsSection>
      {view.changed === null ? null : (
        <Text accessibilityRole="alert" className="text-sm text-foreground">
          {familyText(view.changed, m)}
        </Text>
      )}
      {view.projects.map((project) => (
        <ProjectChoice
          key={`${project.key}:${destination}`}
          project={project}
          destination={destination}
          session={session}
        />
      ))}
    </View>
  );
}

/** Threads of a project whose repository has no single match there. */
function ProjectChoice({
  project,
  destination,
  session,
}: {
  readonly project: FamilyMoveProject;
  readonly destination: EnvironmentId | undefined;
  readonly session: FamilyMoveSession;
}) {
  const m = useMessages();
  const registry = use(RegistryContext);
  const { projectId, clone, picker } = useHandoffProject(
    project.threadRef,
    destination,
    true,
    false,
    undefined,
    undefined,
    true,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the picker is shared with the sheet for one thread and keeps its own choice
  useEffect(() => {
    if (projectId !== undefined && projectId !== project.projectId)
      session.setProject(registry, project.key, projectId);
  }, [projectId, project.projectId, project.key, registry, session]);
  return (
    <View className="gap-2">
      <Text className="text-sm text-foreground">
        {m(msg`Project for the threads on ${{ machine: project.machine }}`)}
      </Text>
      {picker}
      {clone === undefined ? null : <Button label={m(msg("Add project there"))} onPress={clone} />}
    </View>
  );
}

function ProgressHeader({ view }: { readonly view: Progressing }) {
  const m = useMessages();
  return (
    <View className="gap-3 pb-3">
      <Text accessibilityRole="header" className="text-lg font-t3-bold text-foreground">
        {familyText(view.title, m)}
      </Text>
      {view.alert === null ? null : (
        <View
          accessible
          accessibilityRole="alert"
          className="gap-0.5 rounded-xl border border-warning-border bg-warning p-3"
        >
          <Text className="text-sm font-t3-bold text-warning-foreground">
            {familyText(view.alert.title, m)}
          </Text>
          <Text className="text-sm text-warning-foreground">{familyText(view.alert.text, m)}</Text>
        </View>
      )}
      <Text className="text-sm font-t3-bold text-foreground">{familyText(view.count, m)}</Text>
      <Progress
        label={familyText(view.count, m)}
        value={view.total === 0 ? 0 : view.moved / view.total}
      />
      {view.sentence === null ? null : (
        <Text className="text-sm leading-normal text-foreground">
          {familyText(view.sentence, m)}
        </Text>
      )}
    </View>
  );
}

function Notes({ view }: { readonly view: Choose | Progressing }) {
  const m = useMessages();
  const notes = view.kind === "choose" ? view.notes : view.footnote === null ? [] : [view.footnote];
  return (
    <View className="gap-1.5 pt-3">
      {notes.map((note) => {
        const text = familyText(note, m);
        return (
          <Text key={text} className="text-xs leading-normal text-foreground-muted">
            {text}
          </Text>
        );
      })}
      {view.error === null ? null : (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {familyText(view.error, m)}
        </Text>
      )}
    </View>
  );
}

const TONES: Record<FamilyMoveRow["tone"], string> = {
  plain: "text-foreground",
  muted: "text-foreground-muted",
  done: "text-foreground",
  active: "text-foreground",
  warning: "text-warning-foreground",
  error: "text-danger-foreground",
};
const MARKS = {
  done: { name: "checkmark.circle", tint: "accent-adaptive-emerald-600-400" },
  active: { name: "clock", tint: "accent-primary-text" },
  warning: { name: "clock", tint: "accent-warning-foreground" },
  error: { name: "exclamationmark.triangle", tint: "accent-danger-foreground" },
} as const;

function TreeRow({
  row,
  showsMark,
  onToggle,
  onRetry,
}: {
  readonly row: FamilyMoveRow;
  readonly showsMark: boolean;
  readonly onToggle: () => void;
  readonly onRetry: () => void;
}) {
  const m = useMessages();
  const machine = useAtomValue(threadListEnvironmentsAtom).machineByEnvironmentId.get(
    row.environmentId,
  );
  // One that waits is still where it was. One that stays says so on its own line.
  const mark =
    row.tone in MARKS
      ? MARKS[row.tone as keyof typeof MARKS]
      : row.status === null
        ? undefined
        : { name: MACHINE_SYMBOLS[machine ?? "server"], tint: "accent-foreground-muted" };
  const where =
    row.status !== null
      ? familyText(row.status, m)
      : row.to === null
        ? m(msg`Stays on ${{ machine: row.machine }}`)
        : `${row.machine} → ${row.to}`;
  const content = (
    <View className="flex-row">
      {Array.from({ length: Math.min(row.depth, 6) }, (_, level) => (
        <View key={level} className="ms-2 w-3.5 border-s border-border" />
      ))}
      <View className="min-h-11 flex-1 flex-row items-start gap-2.5 py-1.5">
        {row.check !== null ? (
          <SymbolView
            name={row.check.checked ? "checkmark.circle.fill" : "circle"}
            size={20}
            tintColorClassName={
              row.check.checked ? "accent-primary-text" : "accent-foreground-muted"
            }
            className={row.check.disabled ? "opacity-40" : undefined}
          />
        ) : showsMark ? (
          <View className="w-5 items-center pt-0.5">
            {mark === undefined ? null : (
              <SymbolView name={mark.name} size={16} tintColorClassName={mark.tint} />
            )}
          </View>
        ) : null}
        <View className="flex-1 gap-0.5">
          <Text
            numberOfLines={2}
            className={cn(
              "text-sm",
              row.tone === "muted" ? "text-foreground-muted" : "font-t3-bold text-foreground",
            )}
          >
            {row.isLead
              ? `${familyText(row.title, m)} · ${m(msg("Lead"))}`
              : familyText(row.title, m)}
          </Text>
          <Text className={cn("text-xs", TONES[row.tone])}>{where}</Text>
          {row.lines.map((line) => {
            const text = familyText(line, m);
            return (
              <Text key={text} className="text-xs text-foreground-muted">
                {text}
              </Text>
            );
          })}
        </View>
      </View>
    </View>
  );
  if (row.check !== null)
    return (
      <RowPressable
        accessibilityRole="checkbox"
        accessibilityLabel={familyText(row.label, m)}
        accessibilityState={{ checked: row.check.checked, disabled: row.check.disabled }}
        disabled={row.check.disabled}
        onPress={onToggle}
      >
        {content}
      </RowPressable>
    );
  return (
    <View>
      <View accessible accessibilityLabel={familyText(row.label, m)}>
        {content}
      </View>
      {row.canRetry ? (
        <View className="pb-2 ps-8">
          <Button
            size="compact"
            label={m(msg("Try again"))}
            accessibilityLabel={m(msg`Try ${{ title: familyText(row.title, m) }} again`)}
            onPress={onRetry}
          />
        </View>
      ) : null}
    </View>
  );
}
