import { useAtom, useAtomValue } from "@effect/atom-react";
import { cardRefusalAtom } from "@t3tools/client-runtime/state/card-answers";
import {
  LEAD_CHILD_GROUPS,
  type LeadChild,
  type LeadCard,
  type LeadChildMark,
  type LeadRowChild,
  leadBarSummary,
  type LeadBarPart,
  unshownLabel,
} from "@t3tools/client-runtime/state/lead-threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";
import { type ReactNode, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { cardAnswers } from "../../state/cardAnswers.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { leadThreads } from "../../state/leadThreads.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { PendingUserInputCard, RequestError } from "../thread/RequestCards.tsx";
import { useThreadInspectorPreviewOpener } from "../thread/threadInspectorContext.ts";
import {
  askPlace,
  FoldedCard,
  OnTyping,
  PlaceHeading,
  PlaceJump,
  useCardFold,
} from "./CardFold.tsx";
import { AnsweringCard } from "./AnsweringCard.tsx";
import { LateAnswer } from "./LateAnswers.tsx";
import { LeadBrief } from "./LeadBrief.tsx";
import { LeadCatchUp } from "./LeadCatchUp.tsx";
import { LeadCheckIns } from "./LeadCheckIns.tsx";
import { LeadUpdates } from "./LeadUpdates.tsx";
import { SnoozedQuestionsRow, SnoozeQuestionButton } from "./SnoozeQuestion.tsx";

const ROW_LAYOUT = {
  minHeight: 44,
  flexDirection: "row",
  alignItems: "center",
  gap: 10,
  paddingLeft: 4,
  paddingRight: 4,
} as const;
const PAGER_BUTTON_LAYOUT = {
  width: 44,
  height: 44,
  alignItems: "center",
  justifyContent: "center",
} as const;
const LIST_MAX_HEIGHT = 280;

const MARK_ICONS: Record<
  LeadChildMark,
  { readonly name: string; readonly color: (theme: Theme) => string }
> = {
  "needs-you": { name: "questionmark.circle.fill", color: (theme) => theme.warningForeground },
  ready: { name: "checkmark.circle.fill", color: (theme) => theme.done },
  working: { name: "circle.dashed", color: (theme) => theme.working },
  waiting: { name: "clock", color: (theme) => theme.muted },
  failed: { name: "exclamationmark.triangle", color: (theme) => theme.danger },
  done: { name: "checkmark.circle", color: (theme) => theme.muted },
};

export function useOpenThread() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const openInspectorPreview = useThreadInspectorPreviewOpener();
  return (thread: ScopedThreadRef, title: string) => {
    if (openInspectorPreview !== null) openInspectorPreview({ type: "thread", ...thread, title });
    else navigation.push("Thread", { ...thread, title, subtitle: "" });
  };
}

function useOpenChild(leadRef: ScopedThreadRef) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const openInspectorPreview = useThreadInspectorPreviewOpener();
  return (child: LeadChild) => {
    if (child.readOnly && child.machine !== null) {
      const linked = {
        ...child.thread,
        viaEnvironmentId: leadRef.environmentId,
        label: child.machine,
        title: child.title,
      };
      if (openInspectorPreview !== null) openInspectorPreview({ type: "linkedThread", ...linked });
      else navigation.push("LinkedThread", linked);
      return;
    }
    if (openInspectorPreview !== null) {
      openInspectorPreview({ type: "thread", ...child.thread, title: child.title });
      return;
    }
    navigation.push("Thread", { ...child.thread, title: child.title, subtitle: "" });
  };
}

export function ChildRow<Row extends LeadRowChild>(props: {
  readonly child: Row;
  readonly onOpen: (child: Row) => void;
  /** What the row has in the overview. */
  readonly overview?: {
    readonly details: string;
    readonly leading: ReactNode;
    readonly trailing: ReactNode;
  };
}) {
  const theme = useTheme();
  const m = useMessages();
  const { child, overview } = props;
  const icon = child.mark && MARK_ICONS[child.mark];
  const details =
    overview?.details ?? [child.reason?.(m), child.machine].filter(Boolean).join(" · ");
  const needs = overview ? undefined : child.needs?.(m);
  return (
    <Pressable
      accessibilityTitle={[child.title, details, needs].filter(Boolean).join(", ")}
      disabled={child.thread === null}
      onPress={() => props.onOpen(child)}
      layout={ROW_LAYOUT}
    >
      {icon && <Icon name={icon.name} size={15} color={icon.color(theme)} />}
      {overview?.leading}
      <View layout={{ flex: 1 }}>
        <Text
          fontSize={14}
          color={child.receded ? theme.muted : theme.foreground}
          numberOfLines={1}
        >
          {child.title}
        </Text>
        {details ? (
          <Text fontSize={12} color={theme.muted} numberOfLines={overview ? 1 : undefined}>
            {details}
          </Text>
        ) : null}
        {needs ? (
          <Text fontSize={12} color={theme.muted}>
            {needs}
          </Text>
        ) : null}
      </View>
      {overview?.trailing}
      {child.thread && <Icon name="chevron.right" size={11} color={theme.iconMuted} />}
    </Pressable>
  );
}

function ThreadList(props: {
  readonly threadRef: ScopedThreadRef;
  readonly rows: ReadonlyArray<LeadChild>;
}) {
  const theme = useTheme();
  const m = useMessages();
  const openChild = useOpenChild(props.threadRef);
  const [workShown, setWorkShown] = useAtom(leadThreads.workShownAtom(props.threadRef));
  const [settledShown, setSettledShown] = useState(false);
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="never"
      isNestedScrollingEnabled
      layout={{ flex: undefined, flexShrink: 1, maxHeight: LIST_MAX_HEIGHT }}
    >
      <ScrollViewContent>
        <LeadBrief threadRef={props.threadRef} />
        <LeadCheckIns threadRef={props.threadRef} />
        {props.rows.length === 0 ? (
          <Text fontSize={12} color={theme.muted} layout={{ paddingLeft: 4 }}>
            {m(msg("Threads the lead starts show up here."))}
          </Text>
        ) : null}
        {LEAD_CHILD_GROUPS.map(({ state, label }) => {
          const group = props.rows.filter((child) => child.state === state);
          if (group.length === 0) return null;
          const folds = state === "settled";
          return (
            <View key={state}>
              {folds ? (
                <Pressable
                  accessibilityTitle={`${m(label)}, ${group.length}`}
                  onPress={() => setSettledShown(!settledShown)}
                  layout={{ ...ROW_LAYOUT, gap: 6 }}
                >
                  <Text fontSize={12} color={theme.muted} layout={{ flex: 1 }}>
                    {`${m(label)} ${group.length}`}
                  </Text>
                  <Icon
                    name={settledShown ? "chevron.down" : "chevron.right"}
                    size={11}
                    color={theme.iconMuted}
                  />
                </Pressable>
              ) : (
                <Text fontSize={12} color={theme.muted} layout={{ paddingLeft: 4, paddingTop: 6 }}>
                  {m(label)}
                </Text>
              )}
              {(folds && !settledShown ? [] : group).map((child) => (
                <ChildRow
                  key={`${child.thread.environmentId}:${child.thread.threadId}`}
                  child={child}
                  onOpen={openChild}
                />
              ))}
            </View>
          );
        })}
        <Pressable onPress={() => setWorkShown(!workShown)} layout={ROW_LAYOUT}>
          <Icon name={workShown ? "eye.slash" : "eye"} size={15} color={theme.muted} />
          <Text fontSize={14} color={theme.muted}>
            {workShown ? m(msg("Hide the lead's own work")) : m(msg("Show the lead's own work"))}
          </Text>
        </Pressable>
      </ScrollViewContent>
    </ScrollView>
  );
}

// The card's own title row, and above it a lead's row of threads.
const TITLE_HEIGHT = 48;
const DOCK_HEIGHT = 52;

/** A question or a wait, answered here. The dock above a lead's composer and the list of all share it. */
export function LeadCardView(props: {
  readonly card: LeadCard;
  readonly pager?: ReactNode;
  /** Goes to where the question came up. By default it opens the thread that asks. */
  readonly onShowPlace?: (() => void) | undefined;
  readonly reserve?: number;
  /** Answers one of the card's questions in the message box, with its voice and images. */
  readonly onAnswerManually: (questionId: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const openThread = useOpenThread();
  const { card } = props;
  const showPlace =
    props.onShowPlace ??
    (() => {
      askPlace(card);
      openThread(card.thread, card.title);
    });
  const canOperate = useEnvironmentScope(card.thread.environmentId, AuthOrchestrationOperateScope);
  const { own, question, workflows, unshown } = card;
  // Why the card is back: it closes at the press, before the server has the answer.
  const refusal = useAtomValue(cardRefusalAtom(card.id));
  return (
    <View layout={{ gap: 2 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", paddingLeft: 4 }}>
        <PlaceHeading
          title={card.title}
          text={own ? m(msg("Question for you")) : card.title}
          machine={card.machine}
          onPress={showPlace}
        />
        {props.pager}
        {question === null ? null : (
          <SnoozeQuestionButton thread={card.thread} requestId={question.requestId} />
        )}
      </View>
      {question === null ? (
        <View
          layout={{ gap: 10, padding: 12 }}
          style={{ background: theme.cardAlt, cornerRadius: 16 }}
        >
          <Text fontSize={14} color={theme.foreground}>
            {unshown !== undefined
              ? m(unshownLabel(unshown))
              : workflows.length === 0
                ? m(msg("It waits for something only you can do."))
                : m(msg("A workflow on its machine waits for your answer."))}
          </Text>
          {card.waitsFor === null ? null : (
            <Text fontSize={12} color={theme.muted}>
              {card.waitsFor}
            </Text>
          )}
          {unshown?.reason === "unloaded" ? (
            <Button
              label={m(msg("Try again"))}
              tone="primary"
              onPress={() => leadThreads.retryUnshown(appAtomRegistry, card.thread)}
            />
          ) : null}
          {unshown === undefined ? null : (
            <Button
              label={m(msg("Open thread"))}
              tone={unshown.reason === "unloaded" ? "secondary" : "primary"}
              onPress={showPlace}
            />
          )}
          {workflows.map(({ runId, title }) => (
            <Button
              key={runId}
              label={title}
              tone="primary"
              onPress={() =>
                navigation.push("WorkflowRun", {
                  environmentId: card.thread.environmentId,
                  runId,
                  title,
                })
              }
            />
          ))}
        </View>
      ) : (
        <PendingUserInputCard
          key={card.id}
          threadRef={card.thread}
          request={question}
          canOperate={canOperate}
          onStop={null}
          composerShowsStop={false}
          reserve={props.reserve ?? 0}
          onAnswer={(answers, drafts) => cardAnswers.answer(card.thread, question, answers, drafts)}
          onAnswerManually={props.onAnswerManually}
        />
      )}
      <RequestError message={refusal} />
    </View>
  );
}

function Questions(props: {
  readonly threadRef: ScopedThreadRef;
  readonly cardFold: ReturnType<typeof useCardFold>;
  readonly reserve: number;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { page, select, showPlace, fold } = props.cardFold;
  if (page === null) return null;
  if (page.isFolded) {
    return <FoldedCard card={page.card} count={page.count} onOpen={() => select(page.card.id)} />;
  }
  return (
    <LeadCardView
      card={page.card}
      onShowPlace={page.card.own ? showPlace : undefined}
      reserve={props.reserve}
      onAnswerManually={(questionId) => {
        const { question, thread } = page.card;
        if (question === null) return;
        cardAnswers.openBox(props.threadRef, {
          thread,
          request: question,
          questionId,
          fromList: false,
        });
        // The keyboard takes the card's room. The line above the box says which question it is.
        fold();
      }}
      pager={
        page.hasOthers ? (
          <>
            <Pressable
              accessibilityTitle={m(msg("Previous question"))}
              onPress={() => select(page.previousId)}
              layout={PAGER_BUTTON_LAYOUT}
            >
              <Icon name="chevron.left" size={13} color={theme.icon} />
            </Pressable>
            <Text fontSize={12} color={theme.muted}>
              {m(msg`${{ index: page.position }} of ${{ count: page.count }}`)}
            </Text>
            <Pressable
              accessibilityTitle={m(msg("Next question"))}
              onPress={() => select(page.nextId)}
              layout={PAGER_BUTTON_LAYOUT}
            >
              <Icon name="chevron.right" size={13} color={theme.icon} />
            </Pressable>
          </>
        ) : null
      }
    />
  );
}

/** One line. What does not fit wraps out of sight whole, the total first, so no number is cut. */
function SummaryLine(props: { readonly parts: ReadonlyArray<LeadBarPart> }) {
  const theme = useTheme();
  const colors: Partial<Record<LeadBarPart["key"], string>> = {
    "needs-you": theme.warningForeground,
    total: theme.muted,
  };
  return (
    <View layout={{ flex: 1, minWidth: 0, overflow: "hidden" }}>
      {/* As high as one line at the phone's text size. */}
      <Text fontSize={12} color="transparent">
        0
      </Text>
      <View
        layout={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          flexDirection: "row",
          flexWrap: "wrap",
        }}
      >
        {props.parts.map(({ key, text }) => (
          <Text key={key} fontSize={12} color={colors[key] ?? theme.foreground} numberOfLines={1}>
            {text}
          </Text>
        ))}
      </View>
    </View>
  );
}

function Dock(props: { readonly threadRef: ScopedThreadRef }) {
  const theme = useTheme();
  const m = useMessages();
  const rows = useAtomValue(leadThreads.childrenAtom(props.threadRef));
  const lead = useAtomValue(environmentThreadShells.quietThreadShellAtom(props.threadRef));
  const composerAsks = useAtomValue(leadThreads.composerAsksAtom(props.threadRef));
  const [listShown, setListShown] = useState(false);
  const cardFold = useCardFold(props.threadRef);
  const isFolded = cardFold.page?.isFolded === true && !composerAsks && !listShown;
  const needsYou = useAtomValue(leadThreads.countsAtom(props.threadRef))["needs-you"];
  const summary = leadBarSummary(rows, needsYou, lead, m);
  return (
    <View layout={{ gap: 6 }}>
      <OnTyping
        threadRef={props.threadRef}
        onType={() => {
          setListShown(false);
          cardFold.fold();
        }}
      />
      {/* Opaque, because the timeline scrolls underneath. */}
      {isFolded ? null : (
        <View
          layout={{ paddingLeft: 12, paddingRight: 12, borderWidth: 1 }}
          style={{ background: theme.cardAlt, cornerRadius: 20, borderColor: theme.border }}
        >
          <LeadCatchUp threadRef={props.threadRef} />
          <LeadUpdates threadRef={props.threadRef} />
          <Pressable
            accessibilityTitle={summary.spoken}
            onPress={() => setListShown(!listShown)}
            layout={{ ...ROW_LAYOUT, gap: 8 }}
          >
            <Icon name="point.3.connected.trianglepath.dotted" size={13} color={theme.muted} />
            <SummaryLine parts={summary.parts} />
            <Icon
              name={listShown ? "chevron.down" : "chevron.up"}
              size={11}
              color={theme.iconMuted}
            />
          </Pressable>
          {listShown ? <ThreadList threadRef={props.threadRef} rows={rows} /> : null}
        </View>
      )}
      {/* A question that blocks the lead docks in the composer and needs the room; so does the list. */}
      {listShown || composerAsks ? null : (
        <Questions
          threadRef={props.threadRef}
          cardFold={cardFold}
          reserve={TITLE_HEIGHT + DOCK_HEIGHT}
        />
      )}
    </View>
  );
}

/** An `ask_user` card on a thread that leads nothing, such as a lead's child opened by itself. */
function OwnCards(props: { readonly threadRef: ScopedThreadRef }) {
  const cardFold = useCardFold(props.threadRef);
  return useAtomValue(leadThreads.composerAsksAtom(props.threadRef)) ? null : (
    <>
      <OnTyping threadRef={props.threadRef} onType={cardFold.fold} />
      <Questions threadRef={props.threadRef} cardFold={cardFold} reserve={TITLE_HEIGHT} />
    </>
  );
}

/** ThreadScreen's hook above the composer: `ask_user` cards, a lead's threads and what they ask. */
export function LeadThreadDock(props: { readonly threadRef: ScopedThreadRef }) {
  const Content = useAtomValue(leadThreads.isLeadAtom(props.threadRef)) ? Dock : OwnCards;
  const late = useAtomValue(leadThreads.lateAnswersAtom(props.threadRef));
  return (
    <>
      <PlaceJump threadRef={props.threadRef} />
      {late.map((answer) => (
        <LateAnswer key={answer.messageId} answer={answer} />
      ))}
      <SnoozedQuestionsRow threadRef={props.threadRef} />
      <Content
        key={`${props.threadRef.environmentId}:${props.threadRef.threadId}`}
        threadRef={props.threadRef}
      />
      <AnsweringCard threadRef={props.threadRef} />
    </>
  );
}
