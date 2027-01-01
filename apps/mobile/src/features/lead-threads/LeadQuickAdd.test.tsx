// oxlint-disable t3code/no-mock-soup-in-tests -- the native views are replaced; the button, the navigation, the route and the composer's own hooks are real, which is where the box crashed
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

type Children = { readonly children?: ReactNode };
const passThrough = vi.hoisted(
  () =>
    ({ children }: Children) =>
      children,
);

// The real navigation, without the part that loads react-native.
const navigation = await vi.hoisted(async () => {
  const { createRequire } = await import("node:module");
  const requireFromNative = createRequire(
    createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
  );
  return requireFromNative("@react-navigation/core") as typeof import("@react-navigation/native");
});
vi.mock("@react-navigation/native", () => navigation);
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  StyleSheet: { flatten: (style: unknown) => style },
  View: passThrough,
  Pressable: (props: Children & { testID?: string; onPress?: () => void }) => (
    <button data-testid={props.testID} onClick={props.onPress} type="button" />
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({ AppText: passThrough }));
vi.mock("../../components/ui/ControlPill", () => ({
  ControlPill: (props: { label?: string; onPress?: () => void; disabled?: boolean }) => (
    <button disabled={props.disabled} onClick={props.onPress} type="button">
      {props.label}
    </button>
  ),
}));
vi.mock("../../components/ui/KeyboardSheetBody", () => ({
  KeyboardSheetBody: (props: Children & { toolbar?: ReactNode }) => (
    <>
      {props.children}
      {props.toolbar}
    </>
  ),
}));
vi.mock("../../components/ui/Menu", () => ({ Menu: passThrough }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/SheetHeader", () => ({
  SheetHeader: (props: { title: string; onClose?: () => void }) => (
    <button data-testid="close" onClick={props.onClose} type="button">
      {props.title}
    </button>
  ),
}));
vi.mock("../../components/ComposerAttachmentStrip", () => ({
  ComposerAttachmentStrip: () => null,
}));
vi.mock("../threads/ComposerAttachmentButton", () => ({ ComposerAttachmentButton: passThrough }));
vi.mock("../../native/T3ComposerEditor", () => ({
  ComposerEditor: (props: { value: string }) => <div data-testid="editor">{props.value}</div>,
}));
vi.mock("../../components/ComposerContextSheet", () => ({ ComposerContextSheet: () => null }));
vi.mock("../../components/AssistantCitationSheet", () => ({ AssistantCitationSheet: () => null }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "uuid" }));
vi.mock("../layout/AdaptiveWorkspaceLayout", () => ({
  useWorkspacePaneState: () => ({ fileInspector: { supported: false } }),
}));
vi.mock("../../state/peerLinks", () => ({
  useLinkedEnvironments: () => [],
  useLinkedEnvironmentNameReader: () => () => undefined,
}));
vi.mock("../../state/model-mentions", () => ({ useModelMentions: () => [] }));
vi.mock("../../state/use-composer-attachment-actions", () => ({
  useComposerAttachmentActions: () => ({}),
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: Atom.make({ _tag: "Initial" }),
}));
vi.mock("../../state/presentation", () => ({ environmentPresentations: {} }));
vi.mock("../../state/workspace", () => ({ workspaceStateAtom: Atom.make({}) }));
vi.mock("../../state/server", () => ({
  serverEnvironment: { configValueAtom: () => Atom.make(null) },
}));
vi.mock("../../state/thread-outbox", () => ({ enqueueThreadOutboxMessage: vi.fn() }));
vi.mock("../../lib/composerContextClipboard", () => ({ importComposerContextClipboard: vi.fn() }));
vi.mock("../../state/use-composer-drafts", () => {
  const empty = { text: "", attachments: [], context: undefined };
  return {
    clearComposerDraftContent: vi.fn(),
    composerContextImportsAtom: Atom.make({}),
    composerDraftsLoadedAtom: Atom.make(true),
    createComposerDraftContextHistory: () => ({ dispose: () => {} }),
    ensureComposerDraftsLoaded: vi.fn(),
    getComposerDraftSnapshot: () => empty,
    isComposerDraftEmpty: () => true,
    useComposerDraft: () => empty,
    useComposerDraftResetGeneration: () => () => 0,
  };
});
const leads = vi.hoisted(() => ({ list: [] as ReadonlyArray<object> }));
vi.mock("../../state/leadThreads", async () => {
  const { createLeadQuickAdd } = await import("@t3tools/client-runtime/state/lead-quick-add");
  return {
    leadThreads: {
      quickAdd: {
        ...createLeadQuickAdd({
          sourcesAtom: Atom.make([]),
          connectedAtom: () => Atom.make(true),
        }),
        leadsAtom: Atom.make(() => leads.list),
        targetAtom: Atom.make(() => leads.list[0] ?? null),
      },
    },
  };
});

import { attachRootNavigation } from "../../lib/rootNavigation";
import { appAtomRegistry } from "../../state/atom-registry";
import { LeadQuickAddScreen } from "./LeadQuickAdd";
import { LeadQuickAddButton } from "./LeadQuickAddButton";

const { BaseNavigationContainer, createNavigatorFactory, StackRouter, useNavigationBuilder } =
  navigation;

function TopScreen(props: { readonly children: ReactNode }) {
  const { state, descriptors, NavigationContent } = useNavigationBuilder(StackRouter, props);
  return (
    <NavigationContent>{descriptors[state.routes[state.index]!.key]!.render()}</NavigationContent>
  );
}
const createStack = createNavigatorFactory(TopScreen) as unknown as () => {
  Navigator: (props: Children) => ReactNode;
  Screen: (props: { name: string; component: () => ReactNode }) => ReactNode;
};

const lead = {
  ref: { environmentId: EnvironmentId.make("here"), threadId: ThreadId.make("shop") },
  title: "Launch the shop",
  machine: null,
};

it.each([
  ["one lead", [lead]],
  ["no lead left to send to", []],
])("opens from the button above the thread list, and closes: %s", async (_name, list) => {
  leads.list = list;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  await using _root = { [Symbol.asyncDispose]: async () => act(() => root.unmount()) };
  const { Navigator, Screen } = createStack();
  // Like App: the navigation is given to the app's one root ref, which the button opens through.
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <BaseNavigationContainer ref={attachRootNavigation}>
          <Navigator>
            <Screen name="Home" component={LeadQuickAddButton} />
            <Screen name="LeadQuickAdd" component={LeadQuickAddScreen} />
          </Navigator>
        </BaseNavigationContainer>
      </RegistryContext.Provider>,
    ),
  );
  const press = (testId: string) =>
    act(async () => container.querySelector<HTMLElement>(`[data-testid=${testId}]`)!.click());

  await press("lead-quick-add");
  expect(container.querySelector("[data-testid=editor]")).not.toBeNull();
  expect(container.textContent).toContain(list[0]?.title ?? "Pick a lead");

  await press("close");
  expect(container.querySelector("[data-testid=lead-quick-add]")).not.toBeNull();
});
