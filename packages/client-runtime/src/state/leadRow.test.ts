import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { LEAD_THREAD_TAG, ledByTag } from "@t3tools/shared/leadThreads";
import * as Layer from "effect/Layer";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { expect, it } from "vite-plus/test";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { ThreadCommandQueue } from "./threadCommandQueue.ts";
import {
  DEFAULT_SIDEBAR_ROW_LAYOUT,
  MOBILE_DEFAULT_STORED_LAYOUT,
  resolveSidebarRowLayout,
  type SidebarRowLayout,
} from "../threadRowLayout.ts";
import {
  createLeadProjectsAtom,
  indexLeadProjects,
  LEAD_PROJECTS_KEY,
  LEAD_STATUS_KEY,
  type LeadProject,
  leadRowLayout,
} from "./leadRow.ts";
import { createLeadThreadAtoms } from "./leadThreads.ts";
import type { EnvironmentProject } from "./models.ts";
import { v2Project, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const project = (environment: string, repository: string): EnvironmentProject => ({
  ...v2Project,
  environmentId: EnvironmentId.make(environment),
  id: ProjectId.make(`${environment}-${repository}`),
  title: repository,
  workspaceRoot: `/work/${repository}`,
  repositoryIdentity: {
    canonicalKey: `github.com/${repository}`,
    locator: { source: "git-remote", remoteName: "origin", remoteUrl: `git@g:${repository}.git` },
    displayName: repository,
  },
});

const thread = (
  id: string,
  projectId: string,
  over: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  ...v2ThreadShell,
  id: ThreadId.make(id),
  projectId: ProjectId.make(projectId),
  tags: [ledByTag("lead")],
  status: "completed",
  ...over,
});

const lead = thread("lead", "here-acme/shop", { tags: [LEAD_THREAD_TAG] });
const here = EnvironmentId.make("here");
const vps = EnvironmentId.make("vps");

/** A lead in acme/shop here, with threads the test can replace while the row watches. */
const leadRow = (
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  remote = [] as typeof threads,
) => {
  type Snapshot = Atom.Type<
    ReturnType<Parameters<typeof createLeadThreadAtoms>[1]["snapshotAtom"]>
  >;
  type ServerConfigs = Atom.Type<Parameters<typeof createLeadThreadAtoms>[1]["serverConfigsAtom"]>;
  const snapshot = (shown: typeof threads) =>
    ({ threads: shown }) as unknown as OrchestrationV2ShellSnapshot;
  const hereAtom = Atom.make<Snapshot>(snapshot([lead, ...threads]));
  const vpsAtom = Atom.make<Snapshot>(snapshot(remote));
  const config = { featureFlags: { leadThreads: true }, environment: { label: "machine" } };
  const atoms = createLeadThreadAtoms(
    Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(EnvironmentRegistry, {} as EnvironmentRegistry["Service"]),
        Layer.succeed(ThreadCommandQueue, {} as ThreadCommandQueue["Service"]),
      ),
    ),
    {
      serverConfigsAtom: Atom.make(
        new Map([
          [here, config],
          [vps, config],
        ]) as unknown as ServerConfigs,
      ),
      snapshotAtom: (id) => (id === here ? hereAtom : vpsAtom),
      descendantSubagentsAtom: () => Atom.make([]),
      threadStateAtom: () => Atom.make(AsyncResult.initial()),
      ownRequestsAtom: () => Atom.make(null),
      pendingRequestsAtom: () => Atom.make(null),
      connectionPhaseAtom: () => Atom.make("connected" as const),
      visibleTurnItemsAtom: () => Atom.make([]),
      structureValueAtom: (_ref, select) => Atom.make(select(null)),
      leadAsksAtom: () => Atom.make([]),
      snoozedLeadAsksAtom: () => Atom.make([]),
      snoozedRequestsAtom: () => Atom.make(null),
      workflowsLiveAcross: () => Atom.make([]),
      scheduledTasksLive: () => Atom.make(AsyncResult.initial()),
      subagentsAtom: () => Atom.make({ subagents: [] }),
      threadShellAtom: () => Atom.make(null),
      linkedThreadViewAtom: () => Atom.make(AsyncResult.initial()),
    },
  );
  const indexAtom = Atom.make(
    indexLeadProjects({
      projects: [
        project("here", "acme/shop"),
        project("here", "acme/ops"),
        project("here", "acme/docs"),
        project("here", "tools/ops"),
        project("vps", "acme/shop"),
        project("vps", "acme/docs"),
      ],
      settings: { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} },
    }),
  );
  const registry = AtomRegistry.make();
  const shown: Array<ReadonlyArray<string>> = [];
  registry.subscribe(
    createLeadProjectsAtom(
      atoms.projectRefsAtom({ environmentId: here, threadId: lead.id }),
      indexAtom,
    ),
    (projects: ReadonlyArray<LeadProject>) =>
      void shown.push(projects.map(({ title }) => mSource(title))),
    { immediate: true },
  );
  return {
    /** What the row drew, once per time it had to. */
    shown,
    update: (next: typeof threads) => registry.set(hereAtom, snapshot([lead, ...next])),
  };
};

it("shows a lead's own project first, then the others by name, each once", () => {
  expect(leadRow([]).shown).toEqual([["shop"]]);
  expect(leadRow([thread("a", "here-acme/shop")]).shown).toEqual([["shop"]]);
  expect(
    leadRow([
      thread("a", "here-acme/ops"),
      thread("b", "here-acme/docs"),
      thread("c", "here-acme/docs"),
    ]).shown,
  ).toEqual([["shop", "docs", "ops"]]);
  // Two that would read the same keep their owners.
  expect(leadRow([thread("a", "here-acme/ops"), thread("b", "here-tools/ops")]).shown).toEqual([
    ["shop", "acme/ops", "tools/ops"],
  ]);
});

it("counts one repository on two machines once", () => {
  expect(
    leadRow(
      [thread("a", "here-acme/docs")],
      [thread("b", "vps-acme/docs"), thread("c", "vps-acme/shop")],
    ).shown,
  ).toEqual([["shop", "docs"]]);
});

it("draws the row again only when its projects change", () => {
  const docs = thread("a", "here-acme/docs");
  const ops = thread("b", "here-acme/ops");
  const row = leadRow([docs, ops]);
  row.update([ops, { ...docs, status: "running", title: "Renamed" }]);
  row.update([docs, ops, thread("c", "here-acme/ops", { status: "running" })]);
  expect(row.shown).toEqual([["shop", "docs", "ops"]]);
  row.update([{ ...docs, settledOverride: "settled" }, ops]);
  expect(row.shown.slice(1)).toEqual([["shop", "ops"]]);
});

const keys = (layout: SidebarRowLayout) =>
  [layout.top, layout.middle, layout.bottom].map((line) => line.map(({ key }) => key));

it("puts a lead's projects and status into the row layout the user set", () => {
  expect(keys(leadRowLayout(DEFAULT_SIDEBAR_ROW_LAYOUT))).toEqual(
    keys(DEFAULT_SIDEBAR_ROW_LAYOUT).map((line) =>
      line
        .filter((key) => key !== "projectName")
        .map((key) =>
          key === "projectIcon" ? LEAD_PROJECTS_KEY : key === "environment" ? LEAD_STATUS_KEY : key,
        ),
    ),
  );
  expect(keys(leadRowLayout(resolveSidebarRowLayout({}, MOBILE_DEFAULT_STORED_LAYOUT)))[0]).toEqual(
    [LEAD_PROJECTS_KEY, "title", "time"],
  );
  // Without icons in the rows, the projects take the name's place.
  const custom = resolveSidebarRowLayout({
    top: ["title", "time"],
    bottom: ["branch:wide", "projectName"],
    hidden: ["projectIcon", "environment:wide", "pullRequest", "agents"],
  });
  expect(keys(leadRowLayout(custom))[2]!.slice(0, 3)).toEqual([
    LEAD_STATUS_KEY,
    "branch",
    LEAD_PROJECTS_KEY,
  ]);
});
