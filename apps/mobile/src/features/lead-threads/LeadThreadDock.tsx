import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  cardDraftsAtom,
  LEAD_CHILD_GROUPS,
  type LeadCard,
  type LeadChild,
  type LeadChildMark,
  type LeadRowChild,
  leadBarSummary,
  type LeadBarPart,
  unshownLabel,
} from "@t3tools/client-runtime/state/lead-threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigation } from "@react-navigation/native";
import { T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import Animated, { useAnimatedStyle, type DerivedValue } from "react-native-reanimated";

import { type AppSymbolName, SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useQuietThreadShell } from "../../state/entities";
import { cardAnswers } from "../../state/cardAnswers";
import { appAtomRegistry } from "../../state/atom-registry";
import { leadThreads, useIsLeadThread } from "../../state/leadThreads";
import { useOpenLinkedThread, useOpenLinkedThreadRead } from "../threads/useOpenLinkedThread";
import { askPlace, FoldedCard, OnTyping, PlaceHeading, PlaceJump, useCardFold } from "./CardFold";
import { AnsweringCard } from "./AnsweringCard";
import { LateAnswers } from "./LateAnswers";
import { LeadBrief } from "./LeadBrief";
import { LeadCatchUp } from "./LeadCatchUp";
import { LeadCheckIns } from "./LeadCheckIns";
import { LeadChildQuestion } from "./LeadChildQuestion";
import { LeadUpdates } from "./LeadUpdates";
import { SnoozedQuestionsRow, SnoozeQuestionButton } from "./SnoozeQuestion";

const MARK_ICONS: Record<LeadChildMark, { name: AppSymbolName; tint: string }> = {
  "needs-you": { name: "questionmark.circle.fill", tint: "accent-warning-foreground" },
  ready: { name: "checkmark.circle.fill", tint: "accent-adaptive-emerald-600-400" },
  working: { name: "circle.dashed", tint: "accent-foreground-muted" },
  waiting: { name: "clock", tint: "accent-foreground-muted" },
  failed: { name: "exclamationmark.triangle", tint: "accent-danger-foreground" },
  done: { name: "checkmark.circle", tint: "accent-foreground-muted" },
};

export function ChildRow({
  child,
  leadRef,
  overview,
}: {
  readonly child: LeadRowChild;
  readonly leadRef?: ScopedThreadRef;
  /** What the row has in the overview, where a greyed one stays readable. */
  readonly overview?: {
    readonly details: string;
    readonly leading: ReactNode;
    readonly trailing: ReactNode;
    readonly onOpen: (thread: ScopedThreadRef) => void;
  };
}) {
  const openThread = useOpenLinkedThread();
  const openRead = useOpenLinkedThreadRead();
  const m = useMessages();
  const { thread } = child;
  const icon = child.mark && MARK_ICONS[child.mark];
  const details =
    overview?.details ?? [child.reason?.(m), child.machine].filter(Boolean).join(" · ");
  const needs = overview ? undefined : child.needs?.(m);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[child.title, details, needs].filter(Boolean).join(", ")}
      className={cn(
        "min-h-11 flex-row items-center gap-2.5 px-1 active:opacity-70",
        overview && "min-h-[48px]",
        child.receded && !overview && "opacity-55",
      )}
      disabled={thread === null}
      onPress={() => {
        if (thread === null) return;
        if (overview) return overview.onOpen(thread);
        if (child.readOnly && child.machine !== null && leadRef) {
          const linked = { viaEnvironmentId: leadRef.environmentId, label: child.machine };
          openRead(thread, linked, child.title);
          return;
        }
        openThread(thread);
      }}
    >
      {icon && <SymbolView name={icon.name} size={15} tintColorClassName={icon.tint} />}
      {overview?.leading}
      <View className="min-w-0 flex-1">
        <Text
          textRole="footnote"
          className={cn(child.receded && overview && "text-foreground-muted")}
          numberOfLines={1}
        >
          {child.title}
        </Text>
        {details ? (
          <Text className="text-xs text-foreground-muted" numberOfLines={overview ? 1 : undefined}>
            {details}
          </Text>
        ) : null}
        {needs ? <Text className="text-xs text-foreground-muted">{needs}</Text> : null}
      </View>
      {overview?.trailing}
      {thread && (
        <SymbolView name="chevron.right" size={11} tintColorClassName="accent-foreground-muted" />
      )}
    </Pressable>
  );
}

function ThreadList(props: {
  readonly threadRef: ScopedThreadRef;
  readonly rows: ReadonlyArray<LeadChild>;
}) {
  const m = useMessages();
  const [workShown, setWorkShown] = useAtom(leadThreads.workShownAtom(props.threadRef));
  const [settledShown, setSettledShown] = useState(false);
  return (
    <View className="px-3 pb-1">
      <LeadBrief threadRef={props.threadRef} />
      <LeadCheckIns threadRef={props.threadRef} />
      {props.rows.length === 0 ? (
        <Text className="px-1 py-2 text-xs text-foreground-muted">
          <T>Threads the lead starts show up here.</T>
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
                accessibilityRole="button"
                accessibilityState={{ expanded: settledShown }}
                className="min-h-11 flex-row items-center gap-1.5 px-1 active:opacity-70"
                onPress={() => setSettledShown(!settledShown)}
              >
                <Text className="text-xs text-foreground-muted">{m(label)}</Text>
                <Text className="text-xs text-foreground-muted">{group.length}</Text>
                <View className="flex-1" />
                <SymbolView
                  name={settledShown ? "chevron.down" : "chevron.right"}
                  size={11}
                  tintColorClassName="accent-foreground-muted"
                />
              </Pressable>
            ) : (
              <Text className="px-1 pt-1.5 text-xs text-foreground-muted">{m(label)}</Text>
            )}
            {(folds && !settledShown ? [] : group).map((child) => (
              <ChildRow
                key={scopedThreadKey(child.thread.environmentId, child.thread.threadId)}
                child={child}
                leadRef={props.threadRef}
              />
            ))}
          </View>
        );
      })}
      <Pressable
        accessibilityRole="button"
        className="min-h-11 flex-row items-center gap-2.5 px-1 active:opacity-70"
        onPress={() => setWorkShown(!workShown)}
      >
        <SymbolView
          name={workShown ? "eye.slash" : "eye"}
          size={15}
          tintColorClassName="accent-foreground-muted"
        />
        <Text textRole="footnote" className="text-foreground-muted">
          {workShown ? <T>Hide the lead's own work</T> : <T>Show the lead's own work</T>}
        </Text>
      </Pressable>
    </View>
  );
}

function PagerButton(props: {
  readonly label: string;
  readonly icon: AppSymbolName;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      className="size-11 items-center justify-center active:opacity-70"
      onPress={props.onPress}
    >
      <SymbolView name={props.icon} size={13} tintColorClassName="accent-foreground-muted" />
    </Pressable>
  );
}

/** A question or a wait, answered here. The dock above a lead's composer and the list of all share it. */
export function LeadCardView(props: {
  readonly card: LeadCard;
  readonly pager?: ReactNode;
  /** Goes to where the question came up. By default it opens the thread that asks. */
  readonly onShowPlace?: (() => void) | undefined;
  /** Answers one of the card's questions in the message box, with its voice and images. */
  readonly onAnswerManually: (questionId: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const openThread = useOpenLinkedThread();
  const navigation = useNavigation();
  const { card } = props;
  const showPlace =
    props.onShowPlace ??
    (() => {
      askPlace(card);
      openThread(card.thread);
    });
  const [drafts, setDrafts] = useAtom(cardDraftsAtom(card.id));
  const { own, question, workflows, unshown } = card;
  const label = own
    ? gt`Question for you`
    : question === null
      ? gt`${{ title: card.title }} needs you`
      : gt`Question from ${{ title: card.title }}`;
  return (
    <View testID="lead-thread-question" accessibilityLabel={label} className="min-h-0 shrink gap-1">
      <View className="min-h-11 flex-row items-center">
        <PlaceHeading
          title={card.title}
          text={own ? label : card.title}
          machine={card.machine}
          onPress={showPlace}
        />
        {props.pager}
        {question === null ? null : (
          <SnoozeQuestionButton thread={card.thread} requestId={question.requestId} />
        )}
      </View>
      {question === null ? (
        <View className="gap-2.5">
          <Text textRole="body">
            {unshown !== undefined
              ? m(unshownLabel(unshown))
              : workflows.length === 0
                ? gt`It waits for something only you can do.`
                : gt`A workflow on its machine waits for your answer.`}
          </Text>
          {card.waitsFor === null ? null : (
            <Text textRole="footnote" className="text-foreground-secondary">
              {card.waitsFor}
            </Text>
          )}
          {unshown?.reason === "unloaded" ? (
            <Button
              label={gt`Try again`}
              tone="primary"
              onPress={() => leadThreads.retryUnshown(appAtomRegistry, card.thread)}
            />
          ) : null}
          {unshown === undefined ? null : (
            <Button
              label={gt`Open thread`}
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
                navigation.navigate("WorkflowRun", {
                  environmentId: card.thread.environmentId,
                  runId,
                })
              }
            />
          ))}
        </View>
      ) : (
        <LeadChildQuestion
          key={card.id}
          thread={card.thread}
          title={card.title}
          request={question}
          drafts={drafts}
          onDraftsChange={setDrafts}
          onAnswerManually={props.onAnswerManually}
        />
      )}
    </View>
  );
}

function Questions(props: {
  readonly threadRef: ScopedThreadRef;
  readonly cardFold: ReturnType<typeof useCardFold>;
}) {
  const gt = useGT();
  const { page, select, showPlace, fold } = props.cardFold;
  if (page === null) return null;
  return (
    <View className="min-h-0 shrink border-t border-border px-3 pb-3">
      <LeadCardView
        key={page.card.id}
        card={page.card}
        onShowPlace={page.card.own ? showPlace : undefined}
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
              <PagerButton
                label={gt`Previous question`}
                icon="chevron.left"
                onPress={() => select(page.previousId)}
              />
              <Text className="text-xs text-foreground-muted">
                {gt`${{ index: page.position }} of ${{ count: page.count }}`}
              </Text>
              <PagerButton
                label={gt`Next question`}
                icon="chevron.right"
                onPress={() => select(page.nextId)}
              />
            </>
          ) : null
        }
      />
    </View>
  );
}

const PART_CLASSES: Record<LeadBarPart["key"], string> = {
  "needs-you": "text-2xs text-warning-foreground",
  working: "text-2xs",
  active: "text-2xs",
  activity: "text-2xs",
  total: "text-2xs text-foreground-muted",
};

/** One line. What does not fit wraps out of sight whole, the total first, so no number is cut. */
function SummaryLine(props: { readonly parts: ReadonlyArray<LeadBarPart> }) {
  return (
    <View className="min-w-0 flex-1 overflow-hidden">
      {/* As high as one line at the phone's text size. */}
      <Text className="text-2xs opacity-0"> </Text>
      <View className="absolute inset-0 flex-row flex-wrap">
        {props.parts.map(({ key, text }) => (
          <Text key={key} className={PART_CLASSES[key]} numberOfLines={1}>
            {text}
          </Text>
        ))}
      </View>
    </View>
  );
}

function Dock(props: {
  readonly threadRef: ScopedThreadRef;
  readonly maxHeight: DerivedValue<number>;
}) {
  const m = useMessages();
  const rows = useAtomValue(leadThreads.childrenAtom(props.threadRef));
  const lead = useQuietThreadShell(props.threadRef);
  const [listShown, setListShown] = useState(false);
  const cardFold = useCardFold(props.threadRef);
  const { page } = cardFold;
  const { maxHeight } = props;
  const composerAsks = useAtomValue(leadThreads.composerAsksAtom(props.threadRef));
  const heightStyle = useAnimatedStyle(() => ({ maxHeight: maxHeight.value }));
  const needsYou = useAtomValue(leadThreads.countsAtom(props.threadRef))["needs-you"];
  const summary = leadBarSummary(rows, needsYou, lead, m);
  return (
    // Opaque, because the timeline scrolls underneath.
    <Animated.View
      style={heightStyle}
      className="mx-4 mb-2 overflow-hidden rounded-[20px] border-continuous border border-border bg-card"
    >
      <LeadCatchUp threadRef={props.threadRef} />
      <LeadUpdates threadRef={props.threadRef} />
      <OnTyping
        threadRef={props.threadRef}
        onType={() => {
          setListShown(false);
          cardFold.fold();
        }}
      />
      {page?.isFolded && !composerAsks && !listShown ? (
        <FoldedCard
          card={page.card}
          count={page.count}
          onOpen={() => cardFold.select(page.card.id)}
        />
      ) : (
        <>
          <Pressable
            testID="lead-thread-dock"
            accessibilityRole="button"
            accessibilityLabel={summary.spoken}
            accessibilityState={{ expanded: listShown }}
            className="min-h-11 flex-row items-center gap-2 px-3 active:opacity-70"
            onPress={() => setListShown(!listShown)}
          >
            <SymbolView
              name="point.3.connected.trianglepath.dotted"
              size={13}
              tintColorClassName="accent-foreground-muted"
            />
            <SummaryLine parts={summary.parts} />
            <SymbolView
              name={listShown ? "chevron.down" : "chevron.up"}
              size={11}
              tintColorClassName="accent-foreground-muted"
            />
          </Pressable>
          {/* A question that blocks the lead docks below this and needs the room; so does the list. */}
          {listShown ? (
            <ScrollView
              keyboardShouldPersistTaps="handled"
              nestedScrollEnabled
              style={{ flexShrink: 1 }}
            >
              <ThreadList threadRef={props.threadRef} rows={rows} />
            </ScrollView>
          ) : composerAsks ? null : (
            <Questions threadRef={props.threadRef} cardFold={cardFold} />
          )}
        </>
      )}
    </Animated.View>
  );
}

/** An `ask_user` card on a thread that leads nothing, such as a lead's child opened by itself. */
function OwnCards(props: {
  readonly threadRef: ScopedThreadRef;
  readonly maxHeight: DerivedValue<number>;
}) {
  const cardFold = useCardFold(props.threadRef);
  const { page } = cardFold;
  const composerAsks = useAtomValue(leadThreads.composerAsksAtom(props.threadRef));
  const { maxHeight } = props;
  const heightStyle = useAnimatedStyle(() => ({ maxHeight: maxHeight.value }));
  if (page === null || composerAsks) return null;
  return (
    <Animated.View
      style={heightStyle}
      className="mx-4 mb-2 overflow-hidden rounded-[20px] border-continuous border border-border bg-card"
    >
      <OnTyping threadRef={props.threadRef} onType={cardFold.fold} />
      {page.isFolded ? (
        <FoldedCard
          card={page.card}
          count={page.count}
          onOpen={() => cardFold.select(page.card.id)}
        />
      ) : (
        <Questions threadRef={props.threadRef} cardFold={cardFold} />
      )}
    </Animated.View>
  );
}

function ThreadLateAnswers(props: { readonly threadRef: ScopedThreadRef }) {
  const answers = useAtomValue(leadThreads.lateAnswersAtom(props.threadRef));
  return answers.length === 0 ? null : (
    <View className="mx-4 mb-2 gap-1">
      <LateAnswers answers={answers} />
    </View>
  );
}

/** ThreadDetailScreen's hook above the composer: `ask_user` cards, a lead's threads and what they ask. */
export function LeadThreadDock(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly maxHeight: DerivedValue<number>;
}) {
  const { threadRef } = props;
  const isLead = useIsLeadThread(threadRef);
  if (threadRef === null) return null;
  const Content = isLead ? Dock : OwnCards;
  return (
    <>
      <PlaceJump threadRef={threadRef} />
      <ThreadLateAnswers threadRef={threadRef} />
      <SnoozedQuestionsRow threadRef={threadRef} />
      <Content
        key={scopedThreadKey(threadRef.environmentId, threadRef.threadId)}
        {...props}
        threadRef={threadRef}
      />
      <AnsweringCard threadRef={threadRef} />
    </>
  );
}
