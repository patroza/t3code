import { describe, expect, it } from "vite-plus/test";
import * as Atom from "effect/reactivity/Atom";
import * as Layer from "effect/Layer";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerAccountId,
  IssueTrackerKind,
  type IssueTrackerConnectionList,
} from "@t3tools/contracts/issue";

import {
  isStandaloneIssueLink,
  mayContainStandaloneIssueLink,
  resolveIssueLinkTarget,
} from "./issueLinks.ts";
import { createIssueTrackerEnvironmentAtoms } from "./state/issueTrackers.ts";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const PROJECT_A = ProjectId.make("proj-a");
const PROJECT_B = ProjectId.make("proj-b");
const MULTICA = IssueTrackerKind.make("multica");

const projectsEnvA = [
  { id: PROJECT_A, environmentId: ENV_A, repositoryIdentity: null },
  { id: PROJECT_B, environmentId: ENV_A, repositoryIdentity: null },
];
const projectsEnvB = [{ id: PROJECT_A, environmentId: ENV_B, repositoryIdentity: null }];

const trackersEnvA: IssueTrackerConnectionList = {
  trackers: [
    {
      tracker: MULTICA,
      displayName: "Multica",
      host: "multica.ai",
      scopeNoun: "workspace",
      credential: {
        label: "Personal access token",
        helpUrl: "https://multica.ai/docs/auth-tokens",
        fields: [{ key: "server", label: "Server URL", placeholder: "api.multica.ai" }],
      },
      connected: true,
      account: "Patrick",
      detail: null,
      workspace: "multica.ai",
      scopes: [{ key: "acme", name: "Acme" }],
      fields: { server: "api.multica.ai" },
    },
  ],
  accounts: [
    {
      tracker: MULTICA,
      accountId: IssueTrackerAccountId.make("self-host"),
      displayName: "Multica",
      host: "multica.ai",
      scopeNoun: "workspace",
      credential: {
        label: "Personal access token",
        helpUrl: "https://multica.ai/docs/auth-tokens",
        fields: [{ key: "server", label: "Server URL", placeholder: "api.multica.ai" }],
      },
      connected: true,
      account: "Self Host User",
      detail: null,
      workspace: "app.multica.internal",
      scopes: [{ key: "eng", name: "Engineering" }],
      fields: { server: "https://api.multica.internal" },
    },
  ],
  bindings: {
    [PROJECT_A]: { tracker: MULTICA, scope: "acme" },
  },
  accountBindings: {
    [PROJECT_B]: {
      tracker: MULTICA,
      accountId: IssueTrackerAccountId.make("self-host"),
      scope: "eng",
    },
  },
};

const trackersEnvB: IssueTrackerConnectionList = {
  trackers: [
    {
      ...trackersEnvA.trackers[0]!,
      connected: false,
      account: null,
      workspace: undefined,
      scopes: [],
    },
  ],
  accounts: [],
  bindings: {},
  accountBindings: {},
};

describe("Multica standalone issue links & stable connections atom", () => {
  it("keeps createIssueTrackerEnvironmentAtoms().connections memoized with stable atom identity", () => {
    const runtime = Atom.runtime(Layer.empty as never);
    const env = createIssueTrackerEnvironmentAtoms(runtime);
    const first = env.connections({ environmentId: ENV_A, input: {} });
    const second = env.connections({ environmentId: ENV_A, input: {} });
    const other = env.connections({ environmentId: ENV_B, input: {} });
    expect(first).toBe(second);
    expect(first).not.toBe(other);
  });

  it("identifies Multica Cloud and self-hosted issue URL candidates on cold start without firing on prose or GitHub issue URLs", () => {
    expect(mayContainStandaloneIssueLink("See https://multica.ai/acme/issues/ACM-12")).toBe(true);
    expect(mayContainStandaloneIssueLink("See https://www.multica.ai/acme/issues/3D-12")).toBe(
      true,
    );
    expect(
      mayContainStandaloneIssueLink("See https://app.multica.internal/eng/issues/ENG-99"),
    ).toBe(true);
    expect(mayContainStandaloneIssueLink("See https://github.com/org/repo/issues/123")).toBe(false);
    expect(mayContainStandaloneIssueLink("Plain prose without any issue URL")).toBe(false);

    expect(isStandaloneIssueLink("https://multica.ai/acme/issues/ACM-12")).toBe(true);
    expect(isStandaloneIssueLink("https://www.multica.ai/acme/issues/3D-12")).toBe(true);
    expect(isStandaloneIssueLink("https://app.multica.internal/eng/issues/ENG-99")).toBe(true);
    expect(isStandaloneIssueLink("https://github.com/org/repo/issues/123")).toBe(false);
  });

  it("resolves Cloud and self-hosted links per environment, isolates separate environments, and reflects disconnect/reconnect", () => {
    const selfHostedUrl = "https://app.multica.internal/eng/issues/ENG-99";
    const cloudWwwUrl = "https://www.multica.ai/acme/issues/3D-12";
    const unrelatedUrl = "https://unknown.example.com/acme/issues/ACM-12";

    // Environment A resolves Cloud (incl. www) and its configured self-hosted host.
    const cloud = resolveIssueLinkTarget({
      url: cloudWwwUrl,
      projects: projectsEnvA,
      trackers: trackersEnvA,
    });
    expect(cloud?.project.id).toBe(PROJECT_A);
    expect(cloud?.ref).toEqual({
      projectId: PROJECT_A,
      tracker: MULTICA,
      host: "multica.ai",
      scope: "acme",
      key: "3D-12",
    });

    const selfHostedEnvA = resolveIssueLinkTarget({
      url: selfHostedUrl,
      projects: projectsEnvA,
      trackers: trackersEnvA,
    });
    expect(selfHostedEnvA?.project.id).toBe(PROJECT_B);
    expect(selfHostedEnvA?.ref).toEqual({
      projectId: PROJECT_B,
      tracker: MULTICA,
      host: "multica.ai",
      scope: "eng",
      key: "ENG-99",
    });

    // Environment B has no Multica connection: zero cross-environment leakage.
    expect(
      resolveIssueLinkTarget({
        url: selfHostedUrl,
        projects: projectsEnvB,
        trackers: trackersEnvB,
      }),
    ).toBeNull();

    // Unrelated host never matches even when Multica is connected.
    expect(
      resolveIssueLinkTarget({
        url: unrelatedUrl,
        projects: projectsEnvA,
        trackers: trackersEnvA,
      }),
    ).toBeNull();

    // Disconnecting the self-hosted account immediately stops matching; reconnecting restores it.
    const disconnected: IssueTrackerConnectionList = {
      ...trackersEnvA,
      accounts: [],
      accountBindings: {},
    };
    expect(
      resolveIssueLinkTarget({
        url: selfHostedUrl,
        projects: projectsEnvA,
        trackers: disconnected,
      }),
    ).toBeNull();
    expect(
      resolveIssueLinkTarget({
        url: selfHostedUrl,
        projects: projectsEnvA,
        trackers: trackersEnvA,
      })?.project.id,
    ).toBe(PROJECT_B);
  });
});
