// oxlint-disable t3code/no-mock-soup-in-tests -- the replaced modules need a device or a live server; this test guards the fork surface against upstream merges
import { setCardAnswerBox } from "@t3tools/client-runtime/state/card-answer-box";
import { RegistryContext } from "@effect/atom-react";
import { cardFoldAtom, foldCards, openCard } from "@t3tools/client-runtime/state/lead-card-fold";
import type { LeadCard, LeadChild } from "@t3tools/client-runtime/state/lead-threads";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DerivedValue } from "react-native-reanimated";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  send: vi.fn(),
  submit: null as (() => void) | null,
  atoms: null as unknown,
  canSnooze: null as unknown,
  canTell: null as unknown,
  snoozedCount: null as unknown,
  isLead: true,
  option: null as { accessibilityLabel?: string; onLongPress?: () => void } | null,
}));

type BoxProps = { children?: ReactNode };
type OptionProps = BoxProps & {
  accessibilityRole?: string;
  accessibilityLabel?: string;
  onLongPress?: () => void;
};
type TextProps = BoxProps & { selectable?: boolean };
type MarkdownProps = { markdown: string; onTextPress?: () => void };
type InputProps = { accessibilityLabel?: string; value: string };

vi.mock("react-native", () => ({
  Pressable: ({ children, ...props }: OptionProps) => {
    if (props.accessibilityRole === "radio") state.option = props;
    return <div aria-label={props.accessibilityLabel}>{children}</div>;
  },
  Platform: { OS: "ios" },
  ScrollView: ({ children }: BoxProps) => <section>{children}</section>,
  View: ({ children }: BoxProps) => <div>{children}</div>,
}));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardController: { dismiss: vi.fn() } }));
vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: BoxProps) => <div>{children}</div> },
  useAnimatedStyle: () => undefined,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children, selectable }: TextProps) => (
    <span data-selectable={selectable}>{children}</span>
  ),
  AppTextInput: ({ accessibilityLabel, value }: InputProps) => (
    <input aria-label={accessibilityLabel} defaultValue={value} />
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress: () => void }) => {
    state.submit = onPress;
    return <button type="button">{label}</button>;
  },
}));
vi.mock("../../components/ui/Toast", () => ({ Toast: () => null }));
vi.mock("../../components/ui/ListSection", () => ({
  ListSection: ({ children }: BoxProps) => <div>{children}</div>,
}));
vi.mock("../../native/SelectableMarkdownText", () => ({
  SelectableMarkdownText: ({ markdown, onTextPress }: MarkdownProps) => (
    <article data-tap={onTextPress !== undefined}>{markdown}</article>
  ),
}));
vi.mock("../../native/useOpenPullRequest", () => ({ useOpenPullRequest: () => vi.fn() }));
vi.mock("../files/FileMarkdownPreview", () => ({
  useMarkdownPreviewStyles: () => ({ nativeTextStyle: {} }),
}));
vi.mock("../threads/QuestionAttachments", () => ({ QuestionAttachments: () => null }));
vi.mock("../threads/useLiveThreadLinkLabels", () => ({
  useLiveThreadLinkLabels: (markdown: string) => markdown,
}));
vi.mock("./LeadCheckIns", () => ({ LeadCheckIns: () => null }));
vi.mock("../../components/ui/Chip", () => ({ Chip: () => null }));
vi.mock("../../components/ui/ControlPill", () => ({ ControlPill: () => null }));
vi.mock("../../components/ui/useControlTheme", () => ({ useControlTheme: () => ({}) }));
vi.mock("../../state/server", () => {
  const settings = Atom.make({ snoozePresets: [] });
  return { serverEnvironment: { settingsValueAtom: () => settings } };
});
vi.mock("../../lib/clock", () => ({ useNowMinuteMs: () => 0 }));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({
    children,
    accessibilityLabel,
    actions,
  }: OptionProps & { readonly actions?: ReadonlyArray<{ readonly title: string }> }) => (
    <div
      aria-label={accessibilityLabel}
      data-actions={actions?.map(({ title }) => title).join("|")}
    >
      {children}
    </div>
  ),
}));
vi.mock("../threads/CustomSnoozeSheet", () => ({ CustomSnoozeSheet: () => null }));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("../../state/entities", () => ({
  useProject: () => null,
  useQuietThreadShell: () => ({ pendingSubagentRequest: "user_input" }),
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/threads", () => ({
  threadEnvironment: { respondToUserInput: "respond", dismissUserInput: "dismiss" },
}));
vi.mock("../../state/cardAnswers", () => ({
  cardAnswers: {
    isBoxClosedAtom: () => composerAsks,
    boxPicksAtom: () => noPicks,
    answer: (
      thread: { environmentId: string; threadId: string },
      request: { requestId: string },
      answers: unknown,
    ) =>
      state.send("respond", {
        environmentId: thread.environmentId,
        input: { threadId: thread.threadId, requestId: request.requestId, answers },
      }),
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (value: unknown) => state.send(command, value),
}));
vi.mock("../../state/leadThreads", () => ({
  useIsLeadThread: () => state.isLead,
  get leadThreads() {
    return {
      canSnoozeQuestionAtom: () => state.canSnooze,
      canTellSnoozedQuestionAtom: () => state.canTell,
      snoozedCountOfAtom: () => state.snoozedCount,
      ...(state.atoms as object),
    };
  },
}));
vi.mock("../../state/use-composer-drafts", () => ({
  composerDraftsLoadedAtom: Atom.make(true),
  useComposerDraft: () => ({ text: "" }),
}));
vi.mock("../../state/use-thread-detail", () => ({ useTimelineVisibleTurnItems: () => [] }));
vi.mock("../threads/useMessageTimeFormatter", () => ({
  useMessageTimeFormatter: () => () => "15:43",
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "id" }));
vi.mock("./useLeadCatchUp", () => ({ useLeadCatchUp: () => ({}) }));
vi.mock("../threads/useOpenLinkedThread", () => ({
  useOpenLinkedThread: () => vi.fn(),
  useOpenLinkedThreadRead: () => vi.fn(),
}));

import { LeadThreadDock } from "./LeadThreadDock";

const environmentId = EnvironmentId.make("env");

const counts = Atom.make({ "needs-you": 1, ready: 0, working: 0, open: 0, settled: 1 });
const card = (child: LeadChild, over: Partial<LeadCard> = {}): LeadCard => ({
  id: child.title,
  thread: child.thread,
  title: child.title,
  machine: null,
  own: false,
  question: child.question,
  waitsFor: null,
  workflows: [],
  ...over,
});
const composerAsks = Atom.make(false);
state.canSnooze = Atom.make(true);
state.canTell = Atom.make(true);
state.snoozedCount = Atom.make(2);
const noPicks = Atom.make("");
const noAnswers = Atom.make([]);
const lateAnswersAtom = () => noAnswers;
const freshStart = Atom.make(null);

const asking = (id: string, title: string): LeadChild => ({
  thread: { environmentId, threadId: ThreadId.make(id) },
  title,
  state: "needs-you",
  mark: "needs-you",
  reason: null,
  needs: null,
  receded: false,
  machine: null,
  readOnly: false,
  linked: false,
  question: {
    requestId: RuntimeRequestId.make(`request-${id}`),
    createdAt: "2026-12-24T00:00:00.000Z",
    responseCapability: "live",
    dismissible: false,
    questions: [
      {
        id: "q",
        header: "Choice",
        question: `Which one for ${title}?`,
        multiSelect: false,
        options: [{ label: "$50", description: "" }],
        initialAnswer: "$60",
      },
    ],
  },
});

it("shows a lead's threads and answers a question in the thread that asked", () => {
  state.send.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const children = Atom.make<ReadonlyArray<LeadChild>>([
    asking("shipping", "Free shipping"),
    { ...asking("docs", "Docs"), state: "settled", mark: "done", receded: true, question: null },
  ]);
  const cards = Atom.make([card(asking("shipping", "Free shipping"))]);
  const catchUpOffer = Atom.make({ sinceMs: 1, awayMs: 9 * 3_600_000 });
  const updates = Atom.make({ kind: "stuck", count: 5, since: 0, canDeliver: true });
  const workShown = Atom.make(false);
  state.atoms = {
    childrenAtom: () => children,
    catchUpOfferAtom: () => catchUpOffer,
    updatesAtom: () => updates,
    freshStartAtom: () => freshStart,
    workShownAtom: () => workShown,
    cardsAtom: () => cards,
    countsAtom: () => counts,
    composerAsksAtom: () => composerAsks,
    lateAnswersAtom,
  };
  const markup = renderToStaticMarkup(
    <LeadThreadDock
      threadRef={{ environmentId, threadId: ThreadId.make("lead") }}
      maxHeight={{ value: 600 } as DerivedValue<number>}
    />,
  );
  expect(markup).toContain("Catch me up");
  expect(markup).toContain("5 updates waiting since 15:43");
  expect(markup).toContain("2 threads");
  expect(markup).toContain("1 thread needs you");
  expect(markup).toContain("Which one for Free shipping?");
  expect(markup).toContain("Snooze question");
  expect(markup).toContain("Snooze and tell thread");
  expect(markup).toContain("2 snoozed");

  state.submit?.();
  expect(state.send).toHaveBeenCalledWith("respond", {
    environmentId,
    input: { threadId: "shipping", requestId: "request-shipping", answers: { q: "$60" } },
  });
});

it("shows a thread's own ask_user card, also when the thread leads nothing", () => {
  const cards = Atom.make([card(asking("own", "Launch"), { own: true })]);
  state.isLead = false;
  state.atoms = { cardsAtom: () => cards, composerAsksAtom: () => composerAsks, lateAnswersAtom };
  const markup = renderToStaticMarkup(
    <LeadThreadDock
      threadRef={{ environmentId, threadId: ThreadId.make("own") }}
      maxHeight={{ value: 600 } as DerivedValue<number>}
    />,
  );
  expect(markup).toContain("Question for you");
  expect(markup).toContain("Which one for Launch?");
});

it("gives a card's texts to the message renderer, and a long press on an option chooses nothing", () => {
  const child = asking("own", "Launch");
  const [question] = child.question!.questions;
  const options = [{ label: "Rebuild", description: "Down for **ten** minutes" }];
  const request = {
    ...child.question!,
    questions: [{ ...question!, question: "Type **yes**", options }],
  };
  const cards = Atom.make([card({ ...child, question: request }, { own: true })]);
  state.isLead = false;
  state.atoms = { cardsAtom: () => cards, composerAsksAtom: () => composerAsks, lateAnswersAtom };
  const markup = renderToStaticMarkup(
    <LeadThreadDock
      threadRef={{ environmentId, threadId: ThreadId.make("own") }}
      maxHeight={{ value: 600 } as DerivedValue<number>}
    />,
  );
  expect(markup).toContain('<article data-tap="false">Type **yes**</article>');
  expect(markup).toContain('<article data-tap="true">Down for **ten** minutes</article>');
  expect(markup).toContain('<span data-selectable="true">Rebuild</span>');
  // Pressable presses after a long hold unless it has a long press of its own.
  expect(state.option?.onLongPress).toBeDefined();
});

it("keeps the card's buttons outside the part of a card that scrolls", () => {
  const cards = Atom.make([card(asking("own", "Launch"), { own: true })]);
  state.isLead = false;
  state.atoms = { cardsAtom: () => cards, composerAsksAtom: () => composerAsks, lateAnswersAtom };
  const markup = renderToStaticMarkup(
    <LeadThreadDock
      threadRef={{ environmentId, threadId: ThreadId.make("own") }}
      maxHeight={{ value: 600 } as DerivedValue<number>}
    />,
  );
  const scrolls = /<section>.*<\/section>/s.exec(markup)?.[0] ?? "";
  expect(scrolls).toContain("Which one for Launch?");
  expect(scrolls).toContain("$50");
  const stays = markup.replace(scrolls, "");
  expect(stays).toContain("Submit answer");
  expect(stays).toContain("Answer manually");
});

it("folds a card to a line that says how its question starts", () => {
  const cards = [card(asking("own", "Launch"), { own: true })];
  state.isLead = false;
  state.atoms = {
    cardsAtom: () => Atom.make(cards),
    composerAsksAtom: () => composerAsks,
    lateAnswersAtom,
  };
  const registry = AtomRegistry.make();
  registry.set(cardFoldAtom("env:own"), foldCards(cards, "Launch"));
  const draw = () =>
    renderToStaticMarkup(
      <RegistryContext value={registry}>
        <LeadThreadDock
          threadRef={{ environmentId, threadId: ThreadId.make("own") }}
          maxHeight={{ value: 600 } as DerivedValue<number>}
        />
      </RegistryContext>,
    );
  expect(draw()).toContain("Which one for Launch?");
  expect(draw()).not.toContain("Submit answer");
  registry.set(cardFoldAtom("env:own"), openCard("Launch"));
  expect(draw()).toContain("Submit answer");
  expect(draw()).toContain("Show in conversation: Launch");
});

it("shows a wait without a question, with the workflow that asks", () => {
  const cards = Atom.make([
    card(
      { ...asking("smart", "Install on Smart"), question: null },
      {
        machine: "smart",
        waitsFor: "Check the dry run once a minute",
        workflows: [{ runId: "run-1", title: "DRY RUN of T3 release" }],
      },
    ),
  ]);
  state.isLead = false;
  state.atoms = { cardsAtom: () => cards, composerAsksAtom: () => composerAsks, lateAnswersAtom };
  const markup = renderToStaticMarkup(
    <LeadThreadDock
      threadRef={{ environmentId, threadId: ThreadId.make("lead") }}
      maxHeight={{ value: 600 } as DerivedValue<number>}
    />,
  );
  expect(markup).toContain("Install on Smart");
  expect(markup).toContain("DRY RUN of T3 release");
  expect(markup).toContain("Show in conversation: Install on Smart");
});

it("says which card the message box answers, also while the lead asks something itself", () => {
  const { question, thread } = card(asking("own", "Launch"));
  const lead = { environmentId, threadId: ThreadId.make("lead") };
  const registry = AtomRegistry.make();
  setCardAnswerBox(registry, lead, {
    thread,
    request: question!,
    requestId: question!.requestId,
    questionId: "q",
    fromList: false,
  });
  state.isLead = false;
  state.atoms = {
    cardsAtom: () => Atom.make([]),
    composerAsksAtom: () => Atom.make(true),
    lateAnswersAtom,
  };
  const markup = renderToStaticMarkup(
    <RegistryContext value={registry}>
      <LeadThreadDock threadRef={lead} maxHeight={{ value: 600 } as DerivedValue<number>} />
    </RegistryContext>,
  );
  expect(markup).toContain("Which one for Launch?");
});
