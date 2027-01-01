// oxlint-disable t3code/no-mock-soup-in-tests -- the replaced modules need a device or a live server; this test renders the fork build's real settings list and screen
import type { LeadPushServer } from "@t3tools/client-runtime/state/lead-push";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vite-plus/test";

type BoxProps = { children?: ReactNode };
type RowProps = { label: string; target?: string };

const mocks = vi.hoisted(() => ({ query: "", servers: [] as ReadonlyArray<unknown> }));

// What the fork's release build has: its identity from eas.fork.json, and no T3 Connect.
vi.mock("expo-constants", async () => {
  const { applyForkMobileConfig } = await import("../../../app.config.fork");
  const { default: fork } = await import("../../../eas.fork.json");
  const extra = { relay: { url: null }, clerk: { publishableKey: null, jwtTemplate: null } };
  return {
    default: { expoConfig: applyForkMobileConfig({ name: "", slug: "", extra }, fork.env) },
  };
});
vi.mock("react-native", () => ({
  Linking: {},
  Platform: { OS: "ios" },
  View: ({ children }: BoxProps) => <div>{children}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({ useNavigationState: () => null }));
vi.mock("@clerk/expo", () => ({
  useAuth: () => {
    throw new Error("This build has no Clerk provider.");
  },
  useUser: () => ({}),
}));
vi.mock("expo-notifications", () => ({}));
vi.mock("expo-secure-store", () => ({}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => (typeof atom === "function" ? atom() : atom),
  useAtomSet: () => vi.fn(),
}));
vi.mock("@t3tools/client-runtime/state/lead-push", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createLeadPush: () => ({
    settingAtom: { on: false, includeQuestion: false, token: null, servers: {} },
    serversAtom: () => mocks.servers,
  }),
}));
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../lib/runtime", () => ({ runtime: {} }));
vi.mock("../../lib/permissionStatusAtom", () => ({ makePermissionStatusAtom: () => ({}) }));
vi.mock("../../lib/protectedData", () => ({}));
vi.mock("../../native/native-layout-metrics", () => ({ useNativeColumnLayoutMetrics: () => null }));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("../../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("./leadAnswer", () => ({ canAnswerOnNotification: true }));
vi.mock("../../state/leadThreads", () => ({ leadThreads: {} }));
vi.mock("../../state/preferences", () => ({ mobilePreferencesAtom: { _tag: "Initial" } }));
vi.mock("../../state/presentation", () => ({ environmentPresentations: {} }));
vi.mock("../../state/server", () => ({ serverEnvironment: {} }));
vi.mock("../../state/session", () => ({}));
vi.mock("../../state/use-atom-command", () => ({}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useSavedRemoteConnections: () => ({ savedConnectionsById: {} }),
}));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({ createEnvironmentCommand: () => ({}) }));
vi.mock("../agent-awareness/androidNotifications", () => ({}));
vi.mock("../agent-awareness/capabilities", () => ({}));
vi.mock("../agent-awareness/liveActivityPreferences", () => ({
  LiveActivityEnvironmentUpdateError: Schema.Unknown,
}));
vi.mock("../agent-awareness/notificationPermissions", () => ({}));
vi.mock("../agent-awareness/remoteRegistration", () => ({}));
vi.mock("../cloud/linkEnvironment", () => ({
  CloudEnvironmentLinkError: Schema.Unknown,
  linkEnvironmentToCloudWithPreference: null,
  updateLinkedEnvironmentLiveActivityPreference: null,
}));
vi.mock("../cloud/managedRelayState", () => ({}));
vi.mock("../layout/account-presentation", () => ({}));
vi.mock("../layout/adaptive-workspace-context", () => ({
  useAdaptiveWorkspaceLayout: () => ({ layout: { usesSplitView: false } }),
}));
vi.mock("../layout/workspace/navigation-tab-order", () => ({ overflowNavigationTabs: () => [] }));
vi.mock("../layout/workspace/navigation-tabs", () => ({
  useHiddenNavigationTabs: () => [],
  useNavigationTabOrder: () => [],
}));
vi.mock("../layout/workspace/useSelectWorkspaceTab", () => ({ useSelectWorkspaceTab: () => null }));
vi.mock("../layout/workspace/workspace-selection-store", () => ({}));
vi.mock("../layout/workspace/workspace-tab-navigation", () => ({}));
vi.mock("../layout/workspace/WorkspaceTabsContext", () => ({
  useWorkspaceTabControls: () => null,
  useWorkspaceTabsSelector: () => mocks.query,
}));
vi.mock("../settings/SettingsRouteScreen.logic", () => ({}));
vi.mock("../settings/settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    selectedTargets: [],
    projectGroups: [],
    selectedProjectKey: null,
  }),
}));
vi.mock("../settings/components/SettingsEnvironmentFilterHeader", () => ({}));
vi.mock("../settings/components/SettingsRow", () => ({
  SettingsRow: ({ label, target }: RowProps) => <a href={target}>{label}</a>,
}));
vi.mock("../settings/components/SettingsScreen", () => ({
  SettingsScreen: ({ title, children }: BoxProps & { title: string }) => (
    <main aria-label={title}>{children}</main>
  ),
}));
vi.mock("../settings/components/SettingsSection", async () => {
  const { createContext } = await import("react");
  return {
    SettingsSection: ({ children }: BoxProps) => <section>{children}</section>,
    SettingsSidebarContext: createContext(null),
  };
});
vi.mock("../settings/components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: ({ label }: RowProps) => <button type="button">{label}</button>,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: BoxProps) => <p>{children}</p>,
}));
vi.mock("../../components/ui/Dialog", () => ({}));
vi.mock("../../components/ui/EmptyState", () => ({ EmptyState: () => null }));
vi.mock("../../components/ui/Pane", () => ({ usePaneRole: () => null }));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: BoxProps) => <div>{children}</div>,
}));

import { SettingsNotificationsRouteScreen } from "../settings/SettingsNotificationsRouteScreen";
import { WorkspaceSettingsList } from "../settings/SettingsRouteScreen";

const SWITCH = '<button type="button">Notify me when a lead needs me</button>';
const server = (label: string, sends: boolean, connected = true): LeadPushServer => ({
  environmentId: EnvironmentId.make(label),
  label,
  connected,
  sends,
});
const notificationsScreen = (...servers: ReadonlyArray<LeadPushServer>) => {
  mocks.servers = servers;
  return renderToStaticMarkup(<SettingsNotificationsRouteScreen />);
};

beforeEach(() => {
  mocks.query = "";
});

it("a build without T3 Connect lists Notifications in Settings, also in search", () => {
  const row = '<a href="SettingsNotifications">Notifications</a>';
  expect(renderToStaticMarkup(<WorkspaceSettingsList />)).toContain(row);
  mocks.query = "push";
  expect(renderToStaticMarkup(<WorkspaceSettingsList />)).toContain(row);
});

it("its screen has the lead switch, and names the connected servers that cannot notify", () => {
  const screen = notificationsScreen(
    server("m02", true),
    server("Smart", false),
    server("Laptop", false, false),
  );
  expect(screen).toContain(SWITCH);
  expect(screen).toContain("yet: Smart.");
  expect(screen).not.toContain("T3 Connect");
  expect(notificationsScreen(server("m02", true))).not.toContain("<p>");
});

it("its screen says why the switch is missing", () => {
  const screen = notificationsScreen(server("Smart", false));
  expect(screen).not.toContain(SWITCH);
  expect(screen).toContain("lead_push");
  expect(notificationsScreen()).toContain("No server is connected.");
});
