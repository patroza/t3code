// oxlint-disable t3code/no-mock-soup-in-tests -- the replaced modules need a device or a live server; this test guards the fork's token field against upstream merges
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

vi.mock("./PersonalGitHubToken", () => ({
  PersonalGitHubToken: () => <div aria-label="device token" />,
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => false }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../components/ui/AppText", () => ({ AppText: () => null }));
vi.mock("../../components/ui/Dialog", () => ({}));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../../state/environments", () => ({ useEnvironments: () => ({ environments: [] }) }));
vi.mock("../../state/issueTrackers", () => ({}));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({ data: null }) }));
vi.mock("../../state/server", () => ({
  serverEnvironment: { updateSettings: { permissionAtom: () => null } },
}));
vi.mock("../../state/session", () => ({ useEnvironmentsWithScope: () => new Set() }));
vi.mock("../../state/sourceControl", () => ({
  sourceControlEnvironment: { discovery: () => null },
}));
vi.mock("./components/EnvironmentMatrix", () => ({}));
vi.mock("./components/IssueTrackerList", () => ({}));
vi.mock("./components/IssueTrackerSection", () => ({}));
vi.mock("./components/SourceControlAccounts", () => ({}));
vi.mock("./components/SourceControlCredentials", () => ({}));
vi.mock("./components/SourceControlProviderList", () => ({}));
vi.mock("./components/SettingsScreen", () => ({
  SettingsScreen: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("./components/SettingsSection", () => ({}));
vi.mock("./components/SourceControlSignInSection", () => ({}));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({ selectedTargets: [] }),
}));

import {
  SettingsSourceControlHostRouteScreen as Host,
  SettingsSourceControlProviderRouteScreen as Machine,
} from "./SettingsSourceControlDetailRouteScreens";

const environmentId = EnvironmentId.make("here");
const pages = (name: string) => {
  const kind = SourceControlProviderKind.make(name);
  return [
    renderToStaticMarkup(<Host route={{ params: { kind } }} />),
    renderToStaticMarkup(<Machine route={{ params: { kind, environmentId } }} />),
  ];
};

it("shows this phone's GitHub token on the page per host and the page per machine", () => {
  for (const page of pages("github")) expect(page).toContain('aria-label="device token"');
  for (const page of pages("gitlab")) expect(page).not.toContain('aria-label="device token"');
});
