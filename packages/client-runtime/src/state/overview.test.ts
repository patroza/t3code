import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { LEAD_THREAD_TAG } from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { threadKey } from "./entities.ts";
import { type LeadChildState, leadChildPresentation } from "./leadThreads.ts";
import { presentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { createOverviewAtom, isOverviewEmpty, type OverviewRow } from "./overview.ts";

type Shell = OrchestrationV2ThreadShell;
type Input = Parameters<typeof createOverviewAtom>[0];

const NOW = Date.UTC(2026, 11, 25, 12);
const HOUR = 60 * 60 * 1_000;
const at = (hours: number) => DateTime.makeUnsafe(NOW + hours * HOUR);
const thread = (id: string, over: Partial<Shell> = {}): Shell => ({
  ...v2ThreadShell,
  id: ThreadId.make(id),
  title: id,
  status: "completed",
  ...over,
});
const lead = (id: string, over: Partial<Shell> = {}) =>
  thread(id, { tags: [LEAD_THREAD_TAG], ...over });
const working: Partial<Shell> = { activeRunId: RunId.make("run"), status: "running" };
const settled = (hours: number): Partial<Shell> => ({
  settledOverride: "settled",
  settledAt: at(hours),
});
const pullRequest = (
  snapshot: Partial<NonNullable<ThreadPullRequestLink["snapshot"]>>,
  source: ThreadPullRequestLink["source"] = "created",
): Partial<Shell> => ({
  pullRequests: [
    {
      host: "github.com",
      repository: "acme/app",
      number: 12,
      url: "https://github.com/acme/app/pull/12",
      source,
      stack: null,
      snapshot: { state: "open", title: "Change", ...snapshot },
    } as unknown as ThreadPullRequestLink,
  ],
});

const open = (
  machines: Record<
    string,
    { readonly phase?: EnvironmentConnectionPhase; readonly threads: ReadonlyArray<Shell> }
  >,
  asking: ReadonlyArray<string> = [],
) => {
  vi.useFakeTimers({ now: NOW });
  onTestFinished(() => void vi.useRealTimers());
  const threadsOf = (id: EnvironmentId) => machines[id]?.threads ?? [];
  const registry = AtomRegistry.make();
  const atom = createOverviewAtom({
    presentationsAtom: Atom.make(
      new Map(
        Object.entries(machines).map(([id, { phase = "connected" }]) => [
          EnvironmentId.make(id),
          {
            entry: { enabled: true, target: { label: id } },
            connection: { phase, error: null, traceId: null },
          },
        ]),
      ),
    ) as unknown as Input["presentationsAtom"],
    snapshotAtom: (id) =>
      Atom.make({ threads: threadsOf(id) } as unknown as OrchestrationV2ShellSnapshot),
    threadShellAtom: ({ environmentId, threadId }) =>
      Atom.make(
        presentThreadShell(
          environmentId,
          threadsOf(environmentId).find(({ id }) => id === threadId)!,
        ),
      ),
    leadThreads: {
      enabledAtom: () => Atom.make(true),
      countsAtom: ({ environmentId, threadId }) => {
        const counts: Record<LeadChildState, number> = {
          "needs-you": 0,
          ready: 0,
          working: 0,
          open: 0,
          settled: 0,
        };
        for (const shell of threadsOf(environmentId)) {
          if (shell.lineage.parentThreadId !== threadId) continue;
          counts[leadChildPresentation(environmentId, shell).state] += 1;
        }
        return Atom.make(counts);
      },
      askingThreadsAtom: Atom.make(
        new Set(
          asking.map((id) =>
            threadKey({ environmentId: EnvironmentId.make("here"), threadId: ThreadId.make(id) }),
          ),
        ),
      ),
    },
  });
  onTestFinished(registry.mount(atom));
  const said = (rows: ReadonlyArray<OverviewRow>) =>
    rows.map(({ title, reason, until }) => [title, reason?.(mSource) ?? until]);
  return {
    list: () => registry.get(atom),
    groups: () => {
      const { blocked, leads, finished } = registry.get(atom);
      return { blocked: said(blocked), leads: said(leads), finished: said(finished) };
    },
  };
};

const under = (parent: string): Partial<Shell> => ({
  creationSource: "mcp",
  lineage: {
    parentThreadId: ThreadId.make(parent),
    relationshipToParent: "subagent",
    rootThreadId: ThreadId.make(parent),
  },
});

it("shows each thread once, in its most urgent group", () => {
  const conflict = pullRequest({ mergeability: "conflicting" });
  const app = open(
    {
      here: {
        threads: [
          lead("Asks", conflict),
          lead("Stuck", conflict),
          lead("Busy"),
          thread("Child", { ...under("Busy"), ...working }),
          thread("Child of a child", { ...under("Child"), ...settled(-1) }),
          lead("Quiet"),
          // Somebody already works on it, or it only mentions the pull request.
          thread("Fixes it", { ...conflict, ...working }),
          thread("Mentions it", pullRequest({ mergeability: "conflicting" }, "agent")),
          thread("Red", pullRequest({ checksState: "failing" })),
          thread("Merged", {
            ...pullRequest({ state: "merged", mergedAt: DateTime.formatIso(at(-2)) }),
          }),
        ],
      },
    },
    ["Asks"],
  );
  expect(app.groups()).toEqual({
    blocked: [
      ["Stuck", "PR #12 has conflicts"],
      ["Red", "PR #12 checks failing"],
    ],
    leads: [
      ["Busy", "1 thread working"],
      ["Quiet", "No threads working"],
    ],
    finished: [["Merged", "PR #12 merged"]],
  });
});

it("drops a finished thread after 24 hours without waiting for news", () => {
  const app = open({
    here: {
      threads: [
        thread("Yesterday", settled(-25)),
        thread("Soon gone", settled(-23)),
        thread("Just now", settled(-1)),
      ],
    },
  });
  const titles = () => app.list().finished.map(({ title }) => title);
  expect(titles()).toEqual(["Just now", "Soon gone"]);
  vi.advanceTimersByTime(HOUR);
  expect(titles()).toEqual(["Just now"]);
});

it("says until when a lead is put away, and brings it back then", () => {
  const app = open({ here: { threads: [lead("Later", { ...working, snoozedUntil: at(3) })] } });
  expect(app.groups().leads).toEqual([["Later", DateTime.formatIso(at(3))]]);
  vi.advanceTimersByTime(3 * HOUR);
  expect(app.groups().leads).toEqual([["Later", "Working"]]);
});

it("names the leads on a machine it cannot reach, without their old state", () => {
  const threads = [
    lead("Far", working),
    lead("Done", settled(-1)),
    thread("Red", pullRequest({ checksState: "failing" })),
  ];
  const { machines, ...rest } = open({
    here: { threads: [] },
    far: { phase: "offline", threads },
  }).list();
  expect(rest).toEqual({ blocked: [], leads: [], finished: [], loading: false });
  expect(machines.map(({ label, status, leads }) => [label, status(mSource), leads])).toEqual([
    ["far", "Offline", [{ thread: { environmentId: "far", threadId: "Far" }, title: "Far" }]],
  ]);
});

it("does not call it empty while a machine still connects", () => {
  expect(open({ here: { threads: [] } }).list().loading).toBe(false);
  const starting = open({ here: { phase: "connecting", threads: [lead("Lead")] } }).list();
  expect([isOverviewEmpty(starting), starting.loading]).toEqual([true, true]);
});
