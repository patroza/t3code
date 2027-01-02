import { afterEach, describe, expect, it } from "vite-plus/test";
import * as AsyncResult from "effect/reactivity/AsyncResult";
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
import {
  observeMulticaConnections,
  resetMulticaKnownHostsForTest,
  syncMulticaKnownHosts,
} from "./issueLinksFork.ts";

const ENV_ID = EnvironmentId.make("env-1");
const PROJECT_A = ProjectId.make("proj-a");
const PROJECT_B = ProjectId.make("proj-b");
const MULTICA = IssueTrackerKind.make("multica");

const projects = [
  { id: PROJECT_A, environmentId: ENV_ID, repositoryIdentity: null },
  { id: PROJECT_B, environmentId: ENV_ID, repositoryIdentity: null },
];

const trackers: IssueTrackerConnectionList = {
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

afterEach(() => {
  resetMulticaKnownHostsForTest();
});

describe("Multica standalone issue links", () => {
  it("recognizes Multica Cloud (incl. www and digit-leading prefixes) without firing on arbitrary hosts", () => {
    expect(mayContainStandaloneIssueLink("See https://multica.ai/acme/issues/ACM-12")).toBe(true);
    expect(mayContainStandaloneIssueLink("See https://www.multica.ai/acme/issues/3D-12")).toBe(
      true,
    );
    expect(mayContainStandaloneIssueLink("See https://example.com/acme/issues/ACM-12")).toBe(false);
    expect(isStandaloneIssueLink("https://multica.ai/acme/issues/ACM-12")).toBe(true);
    expect(isStandaloneIssueLink("https://www.multica.ai/acme/issues/3D-12")).toBe(true);
    expect(isStandaloneIssueLink("https://example.com/acme/issues/ACM-12")).toBe(false);
  });

  it("gates real web/desktop (mayContainStandaloneIssueLink) and mobile (isStandaloneIssueLink) paths on synced self-hosted hosts and evicts on disconnect", () => {
    const selfHostedUrl = "https://app.multica.internal/eng/issues/ENG-99";
    const unrelatedUrl = "https://unrelated.example.com/eng/issues/ENG-99";

    // Cold start before ServerConfig or connections arrive: self-hosted host is unknown.
    expect(mayContainStandaloneIssueLink(`See ${selfHostedUrl}`)).toBe(false);
    expect(isStandaloneIssueLink(selfHostedUrl)).toBe(false);

    // ServerConfig.multicaAppHosts arrives on connect: both web/desktop and mobile gates open.
    syncMulticaKnownHosts(ENV_ID, ["app.multica.internal"]);
    expect(mayContainStandaloneIssueLink(`See ${selfHostedUrl}`)).toBe(true);
    expect(isStandaloneIssueLink(selfHostedUrl)).toBe(true);
    expect(mayContainStandaloneIssueLink(`See ${unrelatedUrl}`)).toBe(false);
    expect(isStandaloneIssueLink(unrelatedUrl)).toBe(false);

    // Once connections load (e.g. via issueTrackerEnvironment.connections), resolution succeeds.
    observeMulticaConnections(ENV_ID, AsyncResult.success(trackers));
    const selfHosted = resolveIssueLinkTarget({
      url: selfHostedUrl,
      projects,
      trackers,
    });
    expect(selfHosted?.project.id).toBe(PROJECT_B);
    expect(selfHosted?.ref).toEqual({
      projectId: PROJECT_B,
      tracker: MULTICA,
      host: "multica.ai",
      scope: "eng",
      key: "ENG-99",
    });

    // Disconnecting the self-hosted account evicts its host so it no longer triggers probes.
    observeMulticaConnections(
      ENV_ID,
      AsyncResult.success({
        ...trackers,
        accounts: [],
      }),
    );
    expect(mayContainStandaloneIssueLink(`See ${selfHostedUrl}`)).toBe(false);
    expect(isStandaloneIssueLink(selfHostedUrl)).toBe(false);
  });

  it("resolves Cloud (incl. www) and rejects foreign hosts", () => {
    const cloud = resolveIssueLinkTarget({
      url: "https://www.multica.ai/acme/issues/3D-12",
      projects,
      trackers,
    });
    expect(cloud?.project.id).toBe(PROJECT_A);
    expect(cloud?.ref).toEqual({
      projectId: PROJECT_A,
      tracker: MULTICA,
      host: "multica.ai",
      scope: "acme",
      key: "3D-12",
    });

    const foreign = resolveIssueLinkTarget({
      url: "https://unknown.example.com/acme/issues/ACM-12",
      projects,
      trackers,
    });
    expect(foreign).toBeNull();
  });
});
