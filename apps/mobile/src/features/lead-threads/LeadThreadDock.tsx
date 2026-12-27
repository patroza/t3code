import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  cardDraftsAtom,
  LEAD_CHILD_GROUPS,
  type LeadCard,
  type LeadChild,
  type LeadChildMark,
  leadActivityLabel,
  leadStatus,
  leadThreadCountLabel,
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
import { leadThreads, useIsLeadThread } from "../../state/leadThreads";
import { useOpenLinkedThread, useOpenLinkedThreadRead } from "../threads/useOpenLinkedThread";
import {
  askPlace,
  FoldedCard,
  OnTyping,
  PlaceJump,
  ShowPlaceButton,
  useCardFold,
} from "./CardFold";
import { LeadBrief } from "./LeadBrief";
import { LeadCatchUp } from "./LeadCatchUp";
import { LeadCheckIns } from "./LeadCheckIns";
import { LeadChildQuestion } from "./LeadChildQuestion";
import { LeadUpdates } from "./LeadUpdates";

const MARK_ICONS: Record<LeadChildMark, { name: AppSymbolName; tint: string }> = {
  "needs-you": { name: "questionmark.circle.fill", tint: "accent-warning-foreground" },
  ready: { name: "checkmark.circle.fill", tint: "accent-adaptive-emerald-600-400" },
  working: { name: "circle.dashed", tint: "accent-foreground-muted" },
  waiting: { name: "clock", tint: "accent-foreground-muted" },
  failed: { name: "exclamationmark.triangle", tint: "accent-danger-foreground" },
  done: { name: "checkmark.circle", tint: "accent-foreground-muted" },
};

function ChildRow({
  child,
  leadRef,
}: {
  readonly child: LeadChild;
  readonly leadRef: ScopedThreadRef;
}) {
  const openThread = useOpenLinkedThread();
  const openRead = useOpenLinkedThreadRead();
  const m = useMessages();
  const icon = MARK_ICONS[child.mark];
  const details = [child.reason?.(m), child.machine].filter(Boolean).join(" · ");
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[child.title, details].filter(Boolean).join(", ")}
      className={cn(
        "min-h-11 flex-row items-center gap-2.5 px-1 active:opacity-70",
        child.receded && "opacity-55",
      )}
      onPress={() => {
        if (child.readOnly && child.machine !== null) {
          const linked = { viaEnvironmentId: leadRef.environmentId, label: child.machine };
          openRead(child.thread, linked, child.title);
          return;
        }
        openThread(child.thread);
      }}
    >
      <SymbolView name={icon.name} size={15} tintColorClassName={icon.tint} />
      <View className="min-w-0 flex-1">
        <Text textRole="footnote" numberOfLines={1}>
          {child.title}
        </Text>
        {details ? (
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {details}
          </Text>
        ) : null}
      </View>
      <SymbolView name="chevron.right" size={11} tintColorClassName="accent-foreground-muted" />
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
  /** Goes to where the question came up. */
  readonly onShowPlace: () => void;
  /** Opens the thread that asks. By default as any link in this thread does. */
  readonly onOpenThread?: () => void;
  readonly onInputFocusChange?: ((focused: boolean) => void) | undefined;
}) {
  const gt = useGT();
  const openThread = useOpenLinkedThread();
  const navigation = useNavigation();
  const { card } = props;
  const onOpenThread =
    props.onOpenThread ??
    (() => {
      askPlace(card);
      openThread(card.thread);
    });
  const [drafts, setDrafts] = useAtom(cardDraftsAtom(card.id));
  const { own, question, workflows } = card;
  const label = own
    ? gt`Question for you`
    : question === null
      ? gt`${{ title: card.title }} needs you`
      : gt`Question from ${{ title: card.title }}`;
  return (
    <View testID="lead-thread-question" accessibilityLabel={label} className="min-h-0 shrink gap-1">
      <View className="min-h-11 flex-row items-center">
        <Pressable
          accessibilityRole={own ? "header" : "button"}
          className="min-h-11 min-w-0 flex-1 justify-center active:opacity-70"
          disabled={own}
          onPress={onOpenThread}
        >
          <Text className="font-t3-bold text-sm" numberOfLines={1}>
            {own ? label : card.title}
          </Text>
          {card.machine === null ? null : (
            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
              {card.machine}
            </Text>
          )}
        </Pressable>
        <ShowPlaceButton title={card.title} onPress={props.onShowPlace} />
        {props.pager}
      </View>
      {question === null ? (
        <View className="gap-2.5">
          <Text textRole="body">
            {workflows.length === 0
              ? gt`It waits for something only you can do.`
              : gt`A workflow on its machine waits for your answer.`}
          </Text>
          {card.waitsFor === null ? null : (
            <Text textRole="footnote" className="text-foreground-secondary">
              {card.waitsFor}
            </Text>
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
          <Button
            label={gt`Open thread`}
            tone={workflows.length === 0 ? "primary" : "secondary"}
            onPress={onOpenThread}
          />
        </View>
      ) : (
        <LeadChildQuestion
          key={card.id}
          thread={card.thread}
          title={card.title}
          request={question}
          drafts={drafts}
          onDraftsChange={setDrafts}
          onInputFocusChange={props.onInputFocusChange}
        />
      )}
    </View>
  );
}

function Questions(props: {
  readonly cardFold: ReturnType<typeof useCardFold>;
  readonly onInputFocusChange: (focused: boolean) => void;
}) {
  const gt = useGT();
  const { page, select, showPlace } = props.cardFold;
  if (page === null) return null;
  return (
    <View className="min-h-0 shrink border-t border-border px-3 pb-3">
      <LeadCardView
        key={page.card.id}
        card={page.card}
        onShowPlace={showPlace}
        onInputFocusChange={props.onInputFocusChange}
        pager={
          page.count > 1 ? (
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

function Dock(props: {
  readonly threadRef: ScopedThreadRef;
  readonly maxHeight: DerivedValue<number>;
  readonly onInputFocusChange: (focused: boolean) => void;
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
  const status = leadStatus(
    useAtomValue(leadThreads.countsAtom(props.threadRef)),
    leadActivityLabel(lead),
    lead,
  );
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
            accessibilityState={{ expanded: listShown }}
            className="min-h-11 flex-row items-center gap-2 px-4 active:opacity-70"
            onPress={() => setListShown(!listShown)}
          >
            <SymbolView
              name="point.3.connected.trianglepath.dotted"
              size={13}
              tintColorClassName="accent-foreground-muted"
            />
            <Text className="text-xs">{m(leadThreadCountLabel(rows.length))}</Text>
            {rows.length === 0 && !status.needsYou ? null : (
              <Text
                className={
                  status.needsYou
                    ? "min-w-0 shrink text-xs text-warning-foreground"
                    : "min-w-0 shrink text-xs text-foreground-muted"
                }
                numberOfLines={1}
              >
                {m(status.label)}
              </Text>
            )}
            <View className="flex-1" />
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
            <Questions cardFold={cardFold} onInputFocusChange={props.onInputFocusChange} />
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
  readonly onInputFocusChange: (focused: boolean) => void;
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
        <Questions cardFold={cardFold} onInputFocusChange={props.onInputFocusChange} />
      )}
    </Animated.View>
  );
}

/** ThreadDetailScreen's hook above the composer: `ask_user` cards, a lead's threads and what they ask. */
export function LeadThreadDock(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly maxHeight: DerivedValue<number>;
  readonly onInputFocusChange: (focused: boolean) => void;
}) {
  const { threadRef } = props;
  const isLead = useIsLeadThread(threadRef);
  if (threadRef === null) return null;
  const Content = isLead ? Dock : OwnCards;
  return (
    <>
      <PlaceJump threadRef={threadRef} />
      <Content
        key={scopedThreadKey(threadRef.environmentId, threadRef.threadId)}
        {...props}
        threadRef={threadRef}
      />
    </>
  );
}
