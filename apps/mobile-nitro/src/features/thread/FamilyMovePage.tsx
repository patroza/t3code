/** Fork: "Continue on another machine" for a thread with threads under it, as in apps/mobile. */
import { useAtomValue } from "@effect/atom-react";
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
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { familyMoves } from "../../state/familyMove.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { threadListEnvironmentsAtom } from "../../state/threadList.ts";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useHandoffProject } from "./useHandoffProject.tsx";

type Choose = Extract<FamilyMoveView, { kind: "choose" }>;
type Progressing = Extract<FamilyMoveView, { kind: "progress" }>;

export function FamilyMovePage(props: {
  readonly threadRef: ScopedThreadRef;
  readonly suggested?: Parameters<typeof familyMoves.open>[1];
  readonly onClose: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [session] = useState(() => familyMoves.open(props.threadRef, props.suggested));
  const view = useAtomValue(session.viewAtom);
  const { kind } = view;
  const [shown, setShown] = useState(() => familyMovePage(null, view));
  const next = familyMovePage(shown, view);
  if (next !== shown) setShown(next);
  // At the sides the page pads itself, which "always" would do twice.
  const { left, right } = useSafeArea("left", "right");
  const bottomInset = useBottomInset();
  // Notes that it is on screen, and what the user saw first.
  useEffect(() => {
    session.remember(appAtomRegistry, kind);
  }, [kind, session]);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      <ScrollPage
        key={next.page}
        // Below the header even when it all fits, where UIKit would leave it behind.
        insetBehavior={left === 0 && right === 0 ? "always" : "automatic"}
        scrollsInSheet
        gap={16}
        paddingTop={16}
        paddingBottom={24}
        paddingHorizontal={20}
        background={theme.sheet}
      >
        {view.kind === "loading" ? (
          <Text fontSize={14} color={theme.muted}>
            {m(msg("Asking linked machines…"))}
          </Text>
        ) : view.kind === "choose" ? (
          <ChooseThreads view={view} session={session} />
        ) : (
          <MoveProgress view={view} session={session} onClose={props.onClose} />
        )}
      </ScrollPage>
      {/* Below the list, which is often longer than the screen. */}
      {view.kind !== "choose" ? null : (
        <View
          layout={{
            gap: 12,
            paddingTop: 12,
            paddingLeft: left + 20,
            paddingRight: right + 20,
            // Android's sheet already ends above the system's bar.
            paddingBottom: Platform.OS === "android" ? 16 : Math.max(bottomInset, 16),
          }}
        >
          <Notes notes={[]} error={view.error} />
          <Button
            label={familyText(view.action.label, m)}
            tone="primary"
            fullWidth
            disabled={!view.action.enabled}
            onPress={() => void session.start(appAtomRegistry)}
          />
        </View>
      )}
    </View>
  );
}

function ChooseThreads({
  view,
  session,
}: {
  readonly view: Choose;
  readonly session: FamilyMoveSession;
}) {
  const theme = useTheme();
  const m = useMessages();
  const destination = view.destination?.environmentId;
  return (
    <>
      <Text fontSize={14} lineHeight={20} color={theme.secondary}>
        {m(
          msg(
            "Threads move with their conversation and their code, including uncommitted changes. The copies left behind become read-only.",
          ),
        )}
      </Text>
      {view.destinations.length === 0 ? (
        <Text fontSize={14} color={theme.muted}>
          {m(msg("This machine has no linked machines. Link one in Settings on desktop or web."))}
        </Text>
      ) : (
        <GroupedSection title={m(msg("Move to"))}>
          {view.destinations.map(({ environmentId, label }) => (
            <ChoiceRow
              key={environmentId}
              label={label}
              selected={environmentId === destination}
              onPress={() => session.setDestination(appAtomRegistry, environmentId)}
            />
          ))}
        </GroupedSection>
      )}
      <GroupedSection title={m(msg("What moves"))}>
        {view.choices.map(({ id, label, count, selected }) => (
          <ChoiceRow
            key={id}
            label={familyText(label, m)}
            {...(count === null ? {} : { description: familyText(count, m) })}
            selected={selected}
            onPress={() => session.setChoice(appAtomRegistry, id)}
          />
        ))}
      </GroupedSection>
      {view.changed === null ? null : (
        <Text fontSize={14} lineHeight={20} color={theme.foreground}>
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
      <FamilyTree rows={view.rows} session={session} showsMarks={false} />
      <Notes notes={view.notes} error={null} />
    </>
  );
}

function ChoiceRow(props: {
  readonly label: string;
  readonly description?: string;
  readonly selected: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const name =
    props.description === undefined ? props.label : `${props.label}, ${props.description}`;
  return (
    <Pressable
      onPress={props.onPress}
      accessibilityTitle={props.selected ? m(msg`${{ name }}, selected`) : name}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 52,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 10,
        paddingBottom: 10,
      }}
    >
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
          {props.label}
        </Text>
        {props.description === undefined ? null : (
          <Text fontSize={12} color={theme.muted}>
            {props.description}
          </Text>
        )}
      </View>
      {props.selected ? <Icon name="checkmark" size={16} color={theme.primaryText} /> : null}
    </Pressable>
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
  const theme = useTheme();
  const m = useMessages();
  const { projectId, clone, picker } = useHandoffProject(
    project.threadRef,
    destination,
    true,
    false,
    undefined,
    undefined,
    true,
  );
  // The picker is shared with the sheet for one thread and keeps its own choice.
  useEffect(() => {
    if (projectId !== undefined && projectId !== project.projectId)
      session.setProject(appAtomRegistry, project.key, projectId);
  }, [projectId, project.projectId, project.key, session]);
  return (
    <View layout={{ gap: 8 }}>
      <Text fontSize={14} color={theme.foreground}>
        {m(msg`Project for the threads on ${{ machine: project.machine }}`)}
      </Text>
      {picker}
      {clone === undefined ? null : <Button label={m(msg("Add project there"))} onPress={clone} />}
    </View>
  );
}

function MoveProgress({
  view,
  session,
  onClose,
}: {
  readonly view: Progressing;
  readonly session: FamilyMoveSession;
  readonly onClose: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const done = view.total === 0 ? 0 : (view.moved / view.total) * 100;
  const { confirm } = view;
  if (confirm !== null)
    return (
      <>
        <Text fontSize={18} fontWeight="bold" color={theme.foreground}>
          {familyText(confirm.title, m)}
        </Text>
        <Text fontSize={14} lineHeight={20} color={theme.foreground}>
          {familyText(confirm.text, m)}
        </Text>
        <Button
          fullWidth
          tone="danger"
          label={familyText(confirm.cut, m)}
          onPress={() => void session.cut(appAtomRegistry)}
        />
        <Button
          fullWidth
          label={familyText(confirm.keep, m)}
          onPress={() => session.askCut(appAtomRegistry, false)}
        />
      </>
    );
  return (
    <>
      <Text fontSize={18} fontWeight="bold" color={theme.foreground}>
        {familyText(view.title, m)}
      </Text>
      {view.alert === null ? null : (
        <View
          layout={{ gap: 2, padding: 12 }}
          style={{
            background: theme.warningBackground,
            cornerRadius: 12,
          }}
        >
          <Text fontSize={14} fontWeight="bold" color={theme.warningForeground}>
            {familyText(view.alert.title, m)}
          </Text>
          <Text fontSize={14} lineHeight={20} color={theme.warningForeground}>
            {familyText(view.alert.text, m)}
          </Text>
        </View>
      )}
      <View layout={{ gap: 8 }}>
        <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
          {familyText(view.count, m)}
        </Text>
        <View
          layout={{ height: 6, flexDirection: "row" }}
          style={{ background: theme.border, cornerRadius: 3 }}
        >
          <View
            layout={{ width: `${done}%` }}
            style={{ background: theme.primary, cornerRadius: 3 }}
          />
        </View>
      </View>
      {view.sentence === null ? null : (
        <Text fontSize={14} lineHeight={20} color={theme.foreground}>
          {familyText(view.sentence, m)}
        </Text>
      )}
      <FamilyTree rows={view.rows} session={session} showsMarks />
      <Notes notes={view.footnote === null ? [] : [view.footnote]} error={view.error} />
      {view.start === null ? null : (
        <Button
          fullWidth
          label={familyText(view.start, m)}
          onPress={() => void session.startRest(appAtomRegistry)}
        />
      )}
      {view.cut === null ? null : (
        <Button
          fullWidth
          label={familyText(view.cut, m)}
          onPress={() => session.askCut(appAtomRegistry, true)}
        />
      )}
      {view.stop === null ? null : (
        <Button
          fullWidth
          label={familyText(view.stop, m)}
          onPress={() => void session.stop(appAtomRegistry)}
        />
      )}
      {view.again === null ? null : (
        <Button
          fullWidth
          label={familyText(view.again, m)}
          onPress={() => session.chooseAgain(appAtomRegistry)}
        />
      )}
      <Button fullWidth tone="primary" label={m(msg("Close"))} onPress={onClose} />
    </>
  );
}

function Notes({ notes, error }: Pick<Choose, "notes" | "error">) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <>
      {notes.map((note) => {
        const text = familyText(note, m);
        return (
          <Text key={text} fontSize={12} lineHeight={17} color={theme.muted}>
            {text}
          </Text>
        );
      })}
      {error === null ? null : (
        <Text fontSize={14} color={theme.danger}>
          {familyText(error, m)}
        </Text>
      )}
    </>
  );
}

const MARKS = {
  done: "checkmark.circle",
  active: "clock",
  warning: "clock",
  error: "exclamationmark.triangle",
} as const;

function FamilyTree({
  rows,
  session,
  showsMarks,
}: {
  readonly rows: ReadonlyArray<FamilyMoveRow>;
  readonly session: FamilyMoveSession;
  readonly showsMarks: boolean;
}) {
  return (
    <View layout={{ gap: 0 }}>
      {rows.map((row) => (
        <TreeRow key={row.key} row={row} session={session} showsMark={showsMarks} />
      ))}
    </View>
  );
}

function TreeRow({
  row,
  session,
  showsMark,
}: {
  readonly row: FamilyMoveRow;
  readonly session: FamilyMoveSession;
  readonly showsMark: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { check } = row;
  const color =
    row.tone === "muted"
      ? theme.muted
      : row.tone === "warning"
        ? theme.warningForeground
        : row.tone === "error"
          ? theme.danger
          : theme.foreground;
  const machine = useAtomValue(threadListEnvironmentsAtom).machineByEnvironmentId.get(
    row.environmentId,
  );
  // One that waits is still where it was. One that stays says so on its own line.
  const mark =
    row.tone in MARKS
      ? MARKS[row.tone as keyof typeof MARKS]
      : row.status === null
        ? undefined
        : MACHINE_SYMBOLS[machine ?? "server"];
  const markColor =
    row.tone === "done" ? theme.done : row.tone === "active" ? theme.primaryText : color;
  const label = familyText(row.label, m);
  const content = (
    <>
      {Array.from({ length: Math.min(row.depth, 6) }, (_, level) => (
        <View
          key={level}
          layout={{ width: 1, marginLeft: 8, marginRight: 13 }}
          style={{ background: theme.border }}
        />
      ))}
      {check !== null ? (
        <View layout={{ width: 24, paddingTop: 8 }}>
          <Icon
            name={check.checked ? "checkmark.circle.fill" : "circle"}
            size={18}
            color={check.checked ? theme.primaryText : theme.muted}
          />
        </View>
      ) : showsMark ? (
        <View layout={{ width: 24, paddingTop: 9 }}>
          {mark === undefined ? null : <Icon name={mark} size={16} color={markColor} />}
        </View>
      ) : null}
      <View layout={{ flex: 1, gap: 2, paddingTop: 7, paddingBottom: 7 }}>
        <Text
          fontSize={14}
          fontWeight={row.tone === "muted" ? "regular" : "bold"}
          color={row.tone === "muted" ? theme.muted : theme.foreground}
          numberOfLines={2}
        >
          {row.isLead
            ? `${familyText(row.title, m)} · ${m(msg("Lead"))}`
            : familyText(row.title, m)}
        </Text>
        <Text fontSize={12} color={color}>
          {row.status !== null
            ? familyText(row.status, m)
            : row.to === null
              ? m(msg`Stays on ${{ machine: row.machine }}`)
              : `${row.machine} → ${row.to}`}
        </Text>
        {row.lines.map((line) => {
          const text = familyText(line, m);
          return (
            <Text key={text} fontSize={12} lineHeight={16} color={theme.muted}>
              {text}
            </Text>
          );
        })}
        {row.canRetry ? (
          <Button
            compact
            label={m(msg("Try again"))}
            onPress={() => void session.retry(appAtomRegistry, row.key)}
          />
        ) : null}
      </View>
    </>
  );
  return check === null ? (
    <View layout={{ flexDirection: "row" }}>{content}</View>
  ) : (
    <Pressable
      disabled={check.disabled}
      accessibilityTitle={check.checked ? m(msg`${{ name: label }}, selected`) : label}
      onPress={() => session.toggle(appAtomRegistry, row.key)}
      layout={{ flexDirection: "row" }}
      style={{ opacity: check.disabled ? 0.6 : 1 }}
    >
      {content}
    </Pressable>
  );
}
