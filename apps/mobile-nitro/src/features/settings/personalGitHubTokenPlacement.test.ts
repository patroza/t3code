// oxlint-disable t3code/no-mock-soup-in-tests -- the replaced modules need a device or a live server; this test guards the fork's token field against upstream merges
import { Children, type ComponentType, isValidElement, type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ kind: "github" }));

vi.mock("./PersonalGitHubToken.tsx", () => ({ PersonalGitHubToken: () => null }));
vi.mock("nitro-ui-navigation", () => ({
  useRoute: () => ({ params: { kind: mocks.kind, environmentId: "here" } }),
}));
vi.mock("nitro-ui-renderer", () => ({}));
vi.mock("../../i18n/messages.ts", () => ({}));
vi.mock("../../platform/native.ts", () => ({}));
vi.mock("../../state/forge.ts", () => ({}));
vi.mock("../../state/registry.ts", () => ({}));
vi.mock("../../state/server.ts", () => ({}));
vi.mock("../../state/sourceControl.ts", () => ({}));
vi.mock("../../state/threads.ts", () => ({}));
vi.mock("../../ui/Grouped.tsx", () => ({}));
vi.mock("../../ui/Icon.tsx", () => ({}));
vi.mock("../../ui/MenuButton.tsx", () => ({}));
vi.mock("../../ui/theme.ts", () => ({}));
vi.mock("../../ui/uikit.ts", () => ({}));
vi.mock("./controls.tsx", () => ({ SettingsPage: () => null }));
vi.mock("./EnvironmentPicker.tsx", () => ({
  useSettingsScopeFilter: () => ({ selectedTargets: [] }),
}));
vi.mock("./EnvironmentMatrix.tsx", () => ({}));
vi.mock("./IssueTrackerList.tsx", () => ({}));
vi.mock("./SourceControlProviderList.tsx", () => ({}));
vi.mock("./SourceControlCredentials.tsx", () => ({}));
vi.mock("./SourceControlAccounts.tsx", () => ({}));
vi.mock("./sourceControlIcons/index.ts", () => ({}));

import { PersonalGitHubToken } from "./PersonalGitHubToken.tsx";
import { SourceControlHostScreen, SourceControlProviderScreen } from "./SourceControlScreens.tsx";

const showsToken = (screen: () => ReactNode) => {
  const page = screen();
  if (!isValidElement<{ children?: ReactNode }>(page)) return false;
  return Children.toArray(page.props.children).some(
    (child) =>
      isValidElement(child) && (child.type as ComponentType<never>) === PersonalGitHubToken,
  );
};

it("shows this phone's GitHub token on the page per host and the page per machine", () => {
  for (const [kind, shown] of [
    ["github", true],
    ["gitlab", false],
  ] as const) {
    mocks.kind = kind;
    expect(showsToken(SourceControlHostScreen)).toBe(shown);
    expect(showsToken(SourceControlProviderScreen)).toBe(shown);
  }
});
