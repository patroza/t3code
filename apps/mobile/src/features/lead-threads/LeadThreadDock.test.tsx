// oxlint-disable t3code/no-mock-soup-in-tests -- the replaced modules need a device or a live server; this test guards the fork surface against upstream merges
import type { LeadCard, LeadChild } from "@t3tools/client-runtime/state/lead-threads";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DerivedValue } from "react-native-reanimated";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  send: vi.fn(),
  submit: null as (() => void) | null,
  atoms: null as unknown,
  isLead: true,
}));

type BoxProps = { children?: ReactNode };
type InputProps = { accessibilityLabel?: string; value: string };

vi.mock("react-native", () => ({
  Pressable: ({ children }: BoxProps) => <div>{children}</div>,
  ScrollView: ({ children }: BoxProps) => <div>{children}</div>,
  View: ({ children }: BoxProps) => <div>{children}</div>,
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: BoxProps) => <div>{children}</div> },
  useAnimatedStyle: () => undefined,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: BoxProps) => <span>{children}</span>,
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
vi.mock("../../components/ui/ListSection", () => ({
  ListSection: ({ children }: BoxProps) => <div>{children}</div>,
}));
vi.mock("../../state/entities", () => ({
  useQuietThreadShell: () => ({ pendingSubagentRequest: "user_input" }),
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/threads", () => ({
  threadEnvironment: { respondToUserInput: "respond", dismissUserInput: "dismiss" },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (value: unknown) => state.send(command, value),
}));
vi.mock("../../state/leadThreads", () => ({
  useIsLeadThread: () => state.isLead,
  get leadThreads() {
    return state.atoms;
  },
}));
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

const asking = (id: string, title: string): LeadChild => ({
  thread: { environmentId, threadId: ThreadId.make(id) },
  title,
  state: "needs-you",
  mark: "needs-you",
  reason: null,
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
  const awaySince = Atom.make(Date.parse("2026-12-24T00:00:00.000Z"));
  const updates = Atom.make({ kind: "stuck", count: 5, since: 0, canDeliver: true });
  const workShown = Atom.make(false);
  state.atoms = {
    childrenAtom: () => children,
    awaySinceAtom: () => awaySince,
    updatesAtom: () => updates,
    workShownAtom: () => workShown,
    cardsAtom: () => cards,
    countsAtom: () => counts,
    composerAsksAtom: () => composerAsks,
  };
  const markup = renderToStaticMarkup(
    <LeadThreadDock
      threadRef={{ environmentId, threadId: ThreadId.make("lead") }}
      maxHeight={{ value: 600 } as DerivedValue<number>}
      onInputFocusChange={() => {}}
    />,
  );
  expect(markup).toContain("Catch me up");
  expect(markup).toContain("5 updates waiting since 15:43");
  expect(markup).toContain("2 threads");
  expect(markup).toContain("1 thread needs you");
  expect(markup).toContain("Which one for Free shipping?");

  state.submit?.();
  expect(state.send).toHaveBeenCalledWith("respond", {
    environmentId,
    input: { threadId: "shipping", requestId: "request-shipping", answers: { q: "$60" } },
  });
});

it("shows a thread's own ask_user card, also when the thread leads nothing", () => {
  const cards = Atom.make([card(asking("own", "Launch"), { own: true })]);
  state.isLead = false;
  state.atoms = { cardsAtom: () => cards, composerAsksAtom: () => composerAsks };
  const markup = renderToStaticMarkup(
    <LeadThreadDock
      threadRef={{ environmentId, threadId: ThreadId.make("own") }}
      maxHeight={{ value: 600 } as DerivedValue<number>}
      onInputFocusChange={() => {}}
    />,
  );
  expect(markup).toContain("Question for you");
  expect(markup).toContain("Which one for Launch?");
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
  state.atoms = { cardsAtom: () => cards, composerAsksAtom: () => composerAsks };
  const markup = renderToStaticMarkup(
    <LeadThreadDock
      threadRef={{ environmentId, threadId: ThreadId.make("lead") }}
      maxHeight={{ value: 600 } as DerivedValue<number>}
      onInputFocusChange={() => {}}
    />,
  );
  expect(markup).toContain("Install on Smart");
  expect(markup).toContain("DRY RUN of T3 release");
  expect(markup).toContain("Open thread");
});
