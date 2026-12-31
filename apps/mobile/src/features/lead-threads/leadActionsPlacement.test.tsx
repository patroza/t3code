// oxlint-disable t3code/no-mock-soup-in-tests -- the native views and the server state are replaced; the header, its menus, the navigation and the lead hooks are real
import { RegistryContext } from "@effect/atom-react";
import type { LeadThreadActions } from "@t3tools/client-runtime/state/lead-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Atom from "effect/reactivity/Atom";
import { act, createContext, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

type Children = { readonly children?: ReactNode };
interface Entry {
  readonly id?: string;
  readonly title?: string;
  readonly state?: string;
  readonly displayInline?: boolean;
  readonly destructive?: boolean;
  readonly icon?: { readonly name?: string };
  readonly onPress?: () => void;
  readonly children?: ReadonlyArray<Entry>;
  readonly items?: ReadonlyArray<Entry>;
}

// The real navigation, without the part that loads react-native.
const navigation = await vi.hoisted(async () => {
  const { createRequire } = await import("node:module");
  const requireFromNative = createRequire(
    createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
  );
  return requireFromNative("@react-navigation/core") as typeof import("@react-navigation/native");
});
const shown = vi.hoisted(() => ({
  titleMenu: [] as ReadonlyArray<unknown>,
  menus: [] as Array<{ title: string; items: ReadonlyArray<unknown> }>,
}));
const server = vi.hoisted(() => ({
  canMove: false,
  handoff: null as unknown,
  isLead: false,
  actions: null as unknown,
  catchUp: vi.fn(async (..._args: unknown[]) => null),
  setCheckIn: vi.fn(async (..._args: unknown[]) => ({ _tag: "Success" })),
  createLead: vi.fn(),
  renameThread: vi.fn(),
  archiveThread: vi.fn(async () => true),
  confirmDeleteThreads: vi.fn((_threads: unknown, onDeleted?: (keys: Set<string>) => void) => {
    onDeleted?.(new Set(["here:open"]));
  }),
  copyTextWithHaptic: vi.fn(),
  copyThreadReference: vi.fn(async () => true),
  goBack: vi.fn(),
}));

vi.mock("@react-navigation/native", () => navigation);
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: Children) => children,
}));
vi.mock("../../native/StackHeader", () => ({
  NativeStackScreenOptions: (props: {
    options: { headerTitleMenu?: { children: ReadonlyArray<unknown> } };
  }) => {
    shown.titleMenu = props.options.headerTitleMenu?.children ?? [];
    return null;
  },
  useScreenOptionsWriter: () => null,
}));
vi.mock("../../components/ui/nativeHeaderMenu.ios", () => ({
  createNativeHeaderMenu: (menu: (typeof shown.menus)[number]) => {
    shown.menus.push(menu);
    return null;
  },
}));
vi.mock("../../components/ui/Toolbar", () => ({
  Toolbar: Object.assign(({ children }: Children) => children, {
    Button: () => null,
    Custom: () => null,
  }),
}));
vi.mock("../../components/ui/ScreenHeaderButton", () => ({ ScreenHeaderButton: () => null }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/useControlTheme", () => ({ useControlTheme: () => ({ colors: {} }) }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ComposerToolbar", () => ({
  ComposerInlineControl: (props: { label: string; disabled: boolean; onPress: () => void }) => (
    <button disabled={props.disabled} onClick={props.onPress} type="button">
      {props.label}
    </button>
  ),
}));
vi.mock("../../native/NativeWorkspaceColumns", () => ({
  useNativeWorkspaceColumnsSupported: () => false,
}));
vi.mock("../../native/native-layout-metrics", () => ({ useDeviceType: () => "phone" }));
vi.mock("../../native/use-native-mail-search-toolbar", () => ({
  useNativeMailSearchToolbar: () => false,
}));
vi.mock("../../native/TitleMenuTapArea.ios", () => ({ TitleMenuTapArea: () => null }));
vi.mock("../../native/useOpenPullRequest", () => ({ useOpenPullRequest: () => vi.fn() }));
vi.mock("../layout/AdaptiveWorkspaceLayout", () => ({
  useAdaptiveWorkspaceLayout: () => ({ layout: { usesSplitView: false } }),
  useWorkspacePaneState: () => ({ panes: { contentPaneWidth: 390, auxiliaryPaneVisible: false } }),
}));
vi.mock("../layout/adaptive-workspace-context", () => ({ useAdaptiveWorkspaceLayout: () => ({}) }));
vi.mock("../layout/useSidebarToggle", () => ({ useSidebarToggle: () => null }));
vi.mock("../layout/inspector-bar-store", () => ({ InspectorCloseContext: createContext(null) }));
vi.mock("../layout/native-mail-search-toolbar", () => ({
  createNativeMailSearchToolbarItem: () => null,
  NATIVE_MAIL_SEARCH_TOOLBAR_SUPPORTED: false,
}));
vi.mock("../layout/workspace/useAndroidWorkspaceNavigation", () => ({
  useWorkspaceBackNavigation: () => server.goBack,
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));
vi.mock("../home/useThreadListActions", () => ({
  useThreadListActions: () => ({
    renameThread: server.renameThread,
    archiveThread: server.archiveThread,
    confirmDeleteThreads: server.confirmDeleteThreads,
  }),
}));
vi.mock("../threads/CustomSnoozeSheet", () => ({ CustomSnoozeSheet: () => null }));
vi.mock("../threads/use-thread-list-now", () => ({
  useThreadListNow: () => "2026-01-01T00:00:00.000Z",
}));
vi.mock("../threads/useCanShareWithGuest", () => ({ useCanShareWithGuest: () => false }));
vi.mock("../threads/useThreadServersMenu", () => ({ useThreadServersMenu: () => null }));
vi.mock("../threads/useThreadWorkspace", () => ({ useCanMoveThreadWorkspace: () => false }));
vi.mock("../threads/turnThreadIntoProject", () => ({
  canTurnThreadIntoProject: () => false,
  turnThreadIntoProject: vi.fn(),
}));
vi.mock("../threads/threadGroupActions", () => ({
  addThreadToNewGroup: vi.fn(),
  joinThreadGroup: vi.fn(),
  removeThreadFromGroup: vi.fn(),
}));
vi.mock("../pull-requests/pullRequestGlyphs", () => ({ PullRequestGlyph: {} }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "uuid" }));
vi.mock("../../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: server.copyTextWithHaptic }));
vi.mock("../../lib/copyThreadReference", () => ({
  copyThreadReference: server.copyThreadReference,
}));
vi.mock("../../state/entities", () => ({ useThreadShell: () => null }));
vi.mock("../../state/pull-request-observations", () => ({
  useReconciledThreadPullRequests: () => [],
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteEnvironmentRuntime: () => null,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/shell", () => ({ shellEnvironment: {} }));
vi.mock("../../state/movesWhileWorkingFork", () => ({
  useOpenThreadMovesWhileWorking: () => false,
}));
vi.mock("../../state/threadHandoff", () => ({ useCanMoveThreads: () => server.canMove }));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
  useEnvironmentScopeDenied: () => false,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: () =>
      Atom.make({
        availableEditors: [],
        settings: {},
        environment: { label: "here", capabilities: {} },
      }),
  },
}));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: {
    threadShellAtom: () => Atom.make({}),
    listedThreadGroupsAtom: Atom.make([]),
  },
  threadEnvironment: { markUnread: {} },
  startOpeningEnvironmentThread: vi.fn(),
}));
vi.mock("../../state/leadThreads", () => ({
  leadThreads: {
    enabledAtom: () => Atom.make(true),
    actionsAtom: () => Atom.make(() => server.actions),
    catchUp: server.catchUp,
    setCheckIn: server.setCheckIn,
    createLead: server.createLead,
  },
  useIsLeadThread: () => server.isLead,
}));

import { attachRootNavigation } from "../../lib/rootNavigation";
import { appAtomRegistry } from "../../state/atom-registry";
import { workspaceDetailRouter } from "../layout/workspace/workspace-detail-selection";
import { ThreadHeader } from "../threads/ThreadHeader";
import { NewLeadThreadButton } from "./NewLeadThreadButton";

const { BaseNavigationContainer, createNavigatorFactory, StackRouter, useNavigationBuilder } =
  navigation;

function TopScreen(props: { readonly children: ReactNode }) {
  const { state, descriptors, NavigationContent } = useNavigationBuilder(StackRouter, props);
  return (
    <NavigationContent>{descriptors[state.routes[state.index]!.key]!.render()}</NavigationContent>
  );
}
const createStack = createNavigatorFactory(TopScreen) as unknown as () => {
  Navigator: (props: Children & { UNSTABLE_router: unknown }) => ReactNode;
  Screen: (props: { name: string; component: () => ReactNode }) => ReactNode;
};

const environmentId = EnvironmentId.make("here");
const threadId = ThreadId.make("open");
const thread = {
  environmentId,
  id: threadId,
  projectId: ProjectId.make("shop"),
  title: "Launch the shop",
  branch: "feat/shop",
  worktreePath: "/shop",
  archivedAt: null,
  pinnedAt: null,
  settledOverride: null,
  autoSettleDisabledAt: null,
  snoozedUntil: null,
  titleRegeneration: null,
  updatedAt: "2026-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
  lineage: { relationshipToParent: null, parentThreadId: null },
  source: { lineage: { relationshipToParent: null }, creationSource: "web" },
  runtime: { status: "idle", activeTurnId: null },
  runs: [],
  handoff: null,
  pendingBackgroundTasks: [],
} as unknown as EnvironmentThreadShell;
const actions: LeadThreadActions = {
  toggle: "make",
  leads: [{ ref: { environmentId, threadId: ThreadId.make("lead") }, title: "Checkout" }],
  canTakeOut: false,
  startsFresh: null,
  savesStartsFresh: false,
  checkIns: [],
};

// A folder that is no Git repository.
const OpenThread = () => (
  <ThreadHeader
    thread={{ ...thread, handoff: server.handoff as EnvironmentThreadShell["handoff"] }}
    title="Launch the shop"
    subtitle="Shop"
    hasThreadCwd
    cwd="/shop"
    inspectorMode={null}
    onOpenFilesInspector={() => {}}
    gitControls={{
      environmentId,
      threadId,
      currentBranch: null,
      gitStatus: { isRepo: false } as never,
      gitOperationLabel: null,
      canOpenTerminal: true,
      canOperateTerminal: true,
      canOpenFiles: true,
      projectScripts: [],
      terminalSessions: [],
      onOpenTerminal: () => {},
      onOpenNewTerminal: () => {},
      onRunProjectScript: async () => {},
      onPull: async () => {},
      onRunAction: async () => null,
    }}
  />
);
const Draft = () => (
  <NewLeadThreadButton
    project={{ environmentId, id: ProjectId.make("shop") }}
    modelSelection={{ instanceId: "codex", model: "gpt" } as unknown as ModelSelection}
    runtimeMode="full-access"
    disabled={false}
  />
);

let container: HTMLElement;
let root: ReturnType<typeof createRoot>;
async function open(first: () => ReactNode) {
  const { Navigator, Screen } = createStack();
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <BaseNavigationContainer ref={attachRootNavigation}>
          <Navigator UNSTABLE_router={workspaceDetailRouter}>
            <Screen name="Home" component={first} />
            <Screen name="Thread" component={OpenThread} />
          </Navigator>
        </BaseNavigationContainer>
      </RegistryContext.Provider>,
    ),
  );
}
const sections = () => shown.titleMenu as Entry[];
const topEntries = () =>
  sections().flatMap((entry) => (entry.displayInline ? (entry.children ?? []) : [entry]));
const titles = (entries: ReadonlyArray<Entry>) => entries.map(({ title }) => title);
const titleEntry = (title: string) => topEntries().find((entry) => entry.title === title)!;
const everyTitle = (entries: ReadonlyArray<unknown>): Array<string | undefined> =>
  (entries as Entry[]).flatMap((entry) => [entry.title, ...everyTitle(entry.items ?? [])]);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  Object.assign(shown, { titleMenu: [], menus: [] });
  Object.assign(server, { isLead: false, actions, canMove: false, handoff: null });
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("a lead's title menu keeps frequent actions at top level, lead settings under Organize, and archive/delete separated outside Git controls", async () => {
  server.isLead = true;
  server.actions = {
    ...actions,
    toggle: "stop",
    leads: [],
    startsFresh: false,
    savesStartsFresh: false,
    checkIns: [
      { id: "off", label: "Off", everyMs: null, current: false },
      { id: "hourly", label: "Every hour", everyMs: 3_600_000, current: true },
    ],
  };
  await open(OpenThread);

  const menu = titles(topEntries());
  expect(menu[0]).toBe("Catch me up");
  expect(menu).toContain("Pin");
  expect(menu).toContain("Rename");
  expect(menu).toContain("Copy");
  expect(menu).toContain("Organize");
  expect(menu.slice(-2)).toEqual(["Archive", "Delete"]);

  const organizeItems = titleEntry("Organize").children!;
  const organizeTitles = titles(organizeItems);
  expect(organizeTitles).toContain("Stop leading: make this a normal thread");
  expect(organizeTitles).toContain("Start fresh when it gets long");
  expect(organizeTitles).toContain("Check-ins");

  const dangerSection = sections().at(-1)!;
  expect(dangerSection.displayInline).toBe(true);
  expect(titles(dangerSection.children ?? [])).toEqual(["Archive", "Delete"]);

  const copyItems = titleEntry("Copy").children!;
  expect(titles(copyItems)).toEqual(["Copy thread", "Copy thread ID", "Branch", "Path"]);
  await act(async () => copyItems[0]!.onPress!());
  expect(server.copyThreadReference).toHaveBeenCalledOnce();
  await act(async () => copyItems[2]!.onPress!());
  expect(server.copyTextWithHaptic).toHaveBeenCalledWith("feat/shop", { target: "branch" });

  const paces = organizeItems.find((entry) => entry.title === "Check-ins")!.children!;
  expect(paces.map(({ title, state }) => [title, state])).toEqual([
    ["Off", "off"],
    ["Every hour", "on"],
  ]);

  const git = shown.menus.find(({ title }) => title === "Git controls")!;
  expect(everyTitle(git.items).join()).not.toMatch(/lead|catch me up|check-in|fresh/iu);
  expect(new Set(shown.menus.map(({ title }) => title))).toEqual(
    new Set(["Git controls", "Terminal"]),
  );

  await act(async () => titleEntry("Catch me up").onPress!());
  expect(server.catchUp.mock.calls[0]![1]).toEqual({ environmentId, threadId });
  await act(async () => paces[0]!.onPress!());
  expect(server.setCheckIn.mock.calls[0]!.slice(1, 3)).toEqual([{ environmentId, threadId }, null]);

  await act(async () => titleEntry("Archive").onPress!());
  expect(server.archiveThread).toHaveBeenCalledWith(thread);
  expect(server.goBack).toHaveBeenCalledTimes(1);

  await act(async () => titleEntry("Delete").onPress!());
  expect(server.confirmDeleteThreads).toHaveBeenCalledOnce();
  expect(server.goBack).toHaveBeenCalledTimes(2);
});

it("a normal thread's title menu includes copy, rename, organize (with lead options), and archive/delete", async () => {
  await open(OpenThread);
  const menu = titles(topEntries());
  expect(menu).toContain("Rename");
  expect(menu).toContain("Copy");
  expect(menu).toContain("Organize");
  expect(menu.slice(-2)).toEqual(["Archive", "Delete"]);
  const organizeItems = titleEntry("Organize").children!;
  expect(titles(organizeItems)).toContain("Make this a lead thread");
  expect(
    titles(organizeItems.find((entry) => entry.title === "Put under a lead")!.children!),
  ).toEqual(["Checkout"]);
  expect(menu).not.toContain("Catch me up");
});

it.each(["pending", "departing"])(
  "a thread's title menu opens its family's progress while %s",
  async (state) => {
    Object.assign(server, { canMove: true, handoff: { state, family: "move" } });
    await open(OpenThread);
    expect(titles(topEntries())).toContain("Continue on another machine");
  },
);

it("the new-thread screen starts a lead with its project and model, and opens it", async () => {
  server.createLead.mockResolvedValue({
    ref: { environmentId, threadId },
    result: { _tag: "Success" },
  });
  await open(Draft);
  const button = container.querySelector("button")!;
  expect(button.textContent).toBe("New lead thread");
  await act(async () => button.click());
  expect(server.createLead.mock.calls[0]![1]).toMatchObject({
    environmentId,
    projectId: "shop",
    modelSelection: { model: "gpt" },
  });
  expect(titles(titleEntry("Organize").children!)).toContain("Make this a lead thread");
});
