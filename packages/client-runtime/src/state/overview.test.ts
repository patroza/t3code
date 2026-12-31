import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadFamily,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { isLeadThread, LEAD_THREAD_TAG } from "@t3tools/shared/leadThreads";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import { type LeadChildState, leadChildPresentation } from "./leadThreads.ts";
import { presentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { createOverviewAtoms } from "./overview.ts";

type Shell = OrchestrationV2ThreadShell;
type Input = Parameters<typeof createOverviewAtoms>[0];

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

/** The threads of each machine. Those under `leftOut` come only with their lead's family. */
const open = (
  machines: Record<
    string,
    {
      readonly phase?: EnvironmentConnectionPhase;
      readonly threads: ReadonlyArray<Shell>;
      readonly leftOut?: ReadonlyArray<Shell>;
    }
  >,
  { asking = [], underParent = [] }: Partial<Record<"asking" | "underParent", string[]>> = {},
) => {
  vi.useFakeTimers({ now: NOW });
  onTestFinished(() => void vi.useRealTimers());
  const registry = AtomRegistry.make();
  const mounted = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(Atom.keepAlive);
  const familyRead = Atom.make<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, string>>(
    AsyncResult.initial(true),
  ).pipe(Atom.keepAlive);
  const threadsAtom = Atom.make((get) =>
    Object.entries(machines).flatMap(([id, { threads, leftOut = [] }]) => {
      const shown = AsyncResult.isSuccess(get(familyRead))
        ? leftOut.filter(({ lineage }) => get(mounted).has(lineage.rootThreadId))
        : [];
      return [...threads, ...shown].map((shell) =>
        presentThreadShell(EnvironmentId.make(id), shell),
      );
    }),
  );
  const leadIds = (id: EnvironmentId) =>
    new Set(machines[id]!.threads.filter(isLeadThread).map((shell) => shell.id));
  const keys = (ids: ReadonlyArray<string>) =>
    Atom.make(
      new Set(
        ids.map((id) => {
          const [environmentId, threadId] = id.includes("/") ? id.split("/") : ["here", id];
          return threadKey({
            environmentId: EnvironmentId.make(environmentId!),
            threadId: ThreadId.make(threadId!),
          });
        }),
      ),
    );
  const countsAtom = Atom.family((key: string) => {
    const { environmentId, threadId } = parseThreadKey(key);
    return Atom.make((get) => {
      const counts: Record<LeadChildState, number> = {
        "needs-you": 0,
        ready: 0,
        working: 0,
        open: 0,
        settled: 0,
      };
      for (const { source } of get(threadsAtom)) {
        if (source.lineage.parentThreadId !== threadId) continue;
        counts[leadChildPresentation(environmentId, source).state] += 1;
      }
      return counts;
    });
  });
  const mountAtom = Atom.family((threadId: ThreadId) =>
    Atom.make((get) => {
      const set = (change: (ids: Set<string>) => void) => {
        const ids = new Set(get.registry.get(mounted));
        change(ids);
        get.registry.set(mounted, ids);
      };
      set((ids) => ids.add(threadId));
      get.addFinalizer(() => set((ids) => ids.delete(threadId)));
      return null;
    }).pipe(Atom.setIdleTTL(0)),
  );
  const { overviewAtom, leadFamiliesAtom } = createOverviewAtoms({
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
    threadShells: {
      visibleThreadShellsAtom: threadsAtom,
      delegatedUnderParentAtom: keys(underParent),
    },
    threadFamilies: {
      familyAtom: () => familyRead,
      mountAtom: (_environmentId, threadId) => mountAtom(threadId),
    },
    leadThreads: {
      leadIdsAtom: Atom.family((id: EnvironmentId) => Atom.make(leadIds(id))),
      countsAtom: (ref) => countsAtom(threadKey(ref)),
      askingThreadsAtom: keys(asking),
    },
  });
  onTestFinished(registry.mount(overviewAtom));
  const release = registry.mount(leadFamiliesAtom);
  const load = (result: "success" | "failure") =>
    registry.set(
      familyRead,
      result === "success"
        ? AsyncResult.success({ snapshotSequence: 1, threads: [] })
        : AsyncResult.failure(Cause.fail("offline")),
    );
  load("success");
  return {
    registry,
    load,
    release,
    mounted: () => [...registry.get(mounted)],
    waiting: () => registry.set(familyRead, AsyncResult.initial(true)),
    list: () => registry.get(overviewAtom),
    groups: () =>
      Object.fromEntries(
        registry
          .get(overviewAtom)
          .groups.map(({ label, rows }) => [
            mSource(label).split(" ")[0],
            rows.map(({ title, reason, until }) => [title, until ?? reason?.(mSource) ?? null]),
          ]),
      ),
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
          thread("Child of Stuck", { ...under("Stuck"), ...working }),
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
    { asking: ["Asks"] },
  );
  expect(app.groups()).toEqual({
    Blocked: [
      ["Stuck", "PR #12 has conflicts · 1 thread working"],
      ["Red", "PR #12 checks failing"],
    ],
    Leads: [
      ["Busy", "1 thread working"],
      ["Quiet", "No threads working"],
    ],
    Finished: [["Merged", "PR #12 merged"]],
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
  const titles = () => app.list().groups.flatMap(({ rows }) => rows.map(({ title }) => title));
  expect(titles()).toEqual(["Just now", "Soon gone"]);
  vi.advanceTimersByTime(HOUR);
  expect(titles()).toEqual(["Just now"]);
});

it("shows a failed thread that was put away as failed, unless it was merged", () => {
  const failed: Partial<Shell> = { ...settled(-1), status: "failed" };
  const merged = pullRequest({ state: "merged", mergedAt: DateTime.formatIso(at(-2)) });
  const app = open({
    here: { threads: [thread("Broke", failed), thread("Merged", { ...failed, ...merged })] },
  });
  expect(app.groups()).toEqual({
    Finished: [
      ["Broke", "Failed"],
      ["Merged", "PR #12 merged"],
    ],
  });
  expect(app.list().groups[0]?.rows.map(({ mark }) => mark)).toEqual(["failed", "done"]);
});

it("says until when a lead is put away, and brings it back then", () => {
  const app = open({ here: { threads: [lead("Later", { ...working, snoozedUntil: at(3) })] } });
  expect(app.groups().Leads).toEqual([["Later", DateTime.formatIso(at(3))]]);
  vi.advanceTimersByTime(3 * HOUR);
  expect(app.groups().Leads).toEqual([["Later", "Working"]]);
});

it("names the leads on a machine it cannot reach, without their old state", () => {
  const threads = [
    lead("Far", working),
    lead("Done", settled(-1)),
    thread("Red", pullRequest({ checksState: "failing" })),
  ];
  const app = open({ here: { threads: [] }, far: { phase: "offline", threads } });
  expect(app.groups()).toEqual({
    Machines: [
      ["far", "Offline"],
      ["Far", null],
    ],
  });
  expect(app.list().groups[0]).toMatchObject({
    count: 1,
    rows: [{ thread: null }, { mark: null }],
  });
  expect(app.mounted()).toEqual([]);
});

it("does not call it empty while a machine still connects", () => {
  expect(open({ here: { threads: [] } }).list()).toMatchObject({ groups: [], connecting: false });
  const starting = open({ here: { phase: "connecting", threads: [lead("Lead")] } }).list();
  expect(starting).toMatchObject({ groups: [], connecting: true });
});

it("brings in the threads under leads that the server leaves out, while it is open", () => {
  const app = open({
    here: {
      threads: [lead("Lead"), lead("Put away", settled(-30))],
      leftOut: [
        thread("Failed", { ...under("Lead"), status: "failed" }),
        thread("Conflict", { ...under("Lead"), ...pullRequest({ mergeability: "conflicting" }) }),
        thread("Merged", {
          ...under("Lead"),
          ...settled(-1),
          ...pullRequest({ state: "merged", mergedAt: DateTime.formatIso(at(-1)) }),
        }),
        thread("Ready", {
          ...under("Lead"),
          ...pullRequest({ mergeability: "mergeable", mergeAllowed: true }),
        }),
      ],
    },
  });
  expect(app.mounted()).toEqual(["Lead"]);
  expect(app.groups()).toEqual({
    Blocked: [
      ["Failed", "Failed"],
      ["Conflict", "PR #12 has conflicts"],
    ],
    Leads: [["Lead", "Ready to merge"]],
    Finished: [["Merged", "PR #12 merged"]],
  });
  app.release();
  vi.advanceTimersByTime(1);
  expect(app.mounted()).toEqual([]);

  // Under a settled lead only while something can be new there.
  const conflict = pullRequest({ mergeability: "conflicting" });
  const failed: Partial<Shell> = { status: "failed" };
  const away: Partial<Shell> = {
    ...settled(-72),
    latestRunRequestedAt: at(-74),
    latestRunCompletedAt: at(-73),
  };
  const later = open({
    here: {
      threads: [
        lead("Today", { ...away, ...settled(-2) }),
        // A thread that ends its turn reports to its lead, which then takes one too.
        lead("Went on", { ...away, latestRunCompletedAt: at(-50) }),
        lead("Goes on", { ...away, latestRunRequestedAt: at(0), latestRunCompletedAt: null }),
        // Nothing has run since, but it knows the pull request of its thread.
        lead("Has a pull request", { ...away, ...pullRequest({}, "agent") }),
        lead("Works", away),
        thread("Child", { ...under("Works"), ...working }),
        lead("Over", { ...away, ...pullRequest({ state: "merged" }, "agent") }),
      ],
      leftOut: [
        thread("Failed today", { ...under("Today"), ...failed }),
        thread("Merged today", {
          ...under("Today"),
          ...pullRequest({ state: "merged", mergedAt: DateTime.formatIso(at(-1)) }),
        }),
        thread("Failed later", { ...under("Went on"), ...failed }),
        thread("Conflict", { ...under("Has a pull request"), ...conflict }),
        thread("Beside it", { ...under("Works"), ...failed }),
        thread("Not known", { ...under("Over"), ...failed }),
      ],
    },
  });
  expect(later.mounted()).toEqual(["Today", "Went on", "Goes on", "Has a pull request", "Works"]);
  expect(later.groups()).toEqual({
    Blocked: [
      ["Failed today", "Failed"],
      ["Failed later", "Failed"],
      ["Conflict", "PR #12 has conflicts"],
      ["Beside it", "Failed"],
    ],
    Leads: [["Works", "1 thread working"]],
    Finished: [
      ["Merged today", "PR #12 merged"],
      ["Today", "Settled"],
    ],
  });
  later.waiting();
  expect(later.list().loading).toBe(true);
});

it("does not say that a lead is idle before its threads are read", () => {
  const app = open({ here: { threads: [lead("Lead")] } });
  expect(app.groups().Leads).toEqual([["Lead", "No threads working"]]);
  app.waiting();
  expect(app.groups().Leads).toEqual([["Lead", "Loading…"]]);
  expect(app.list().loading).toBe(true);
  app.load("failure");
  expect(app.groups().Leads).toEqual([["Lead", "Couldn't load its threads"]]);
  expect(app.list().loading).toBe(false);
});

it("keeps a failed thread blocked once the user has seen the failure", () => {
  const seen: Partial<Shell> = {
    status: "failed",
    latestRunId: RunId.make("run"),
    latestRunCompletedAt: at(-2),
    lastVisitedAt: at(-1),
  };
  const app = open({ here: { threads: [thread("Broken", seen), lead("Broken lead", seen)] } });
  expect(app.groups()).toEqual({
    Blocked: [
      ["Broken", "Failed"],
      ["Broken lead", "Failed"],
    ],
  });
});

it("shows a thread that moved to another machine once, where it is now", () => {
  const conflict = pullRequest({ mergeability: "conflicting" });
  const from = (id: string): Partial<Shell> => ({
    movedFrom: { environmentId: EnvironmentId.make("here"), threadId: ThreadId.make(id) },
  });
  const app = open({
    here: { threads: [lead("Lead"), thread("Stuck", conflict)] },
    there: {
      threads: [
        lead("Lead there", { ...from("Lead"), title: "Lead" }),
        thread("Stuck there", { ...conflict, ...from("Stuck"), title: "Stuck" }),
      ],
    },
  });
  expect(app.groups()).toEqual({
    Blocked: [["Stuck", "PR #12 has conflicts"]],
    Leads: [["Lead", "No threads working"]],
  });
  expect(
    app.list().groups.flatMap(({ rows }) => rows.map(({ thread }) => thread?.threadId)),
  ).toEqual(["Stuck there", "Lead there"]);
});

it("shows a thread started from another machine only when a lead started it", () => {
  const conflict = pullRequest({ mergeability: "conflicting" });
  const startedBy = (id: string): Partial<Shell> => ({
    delegatedFrom: {
      environmentId: EnvironmentId.make("here"),
      threadId: ThreadId.make(id),
      title: id,
    },
  });
  const app = open(
    {
      here: { threads: [lead("Lead"), thread("Agent", settled(-30))] },
      there: {
        threads: [
          thread("For the lead", { ...conflict, ...startedBy("Lead") }),
          thread("For the agent", { ...conflict, ...startedBy("Agent") }),
        ],
      },
    },
    { underParent: ["there/For the lead", "there/For the agent"] },
  );
  expect(app.groups().Blocked).toEqual([["For the lead", "PR #12 has conflicts"]]);
  // The machine with most threads goes without saying.
  expect(app.list().groups.map(({ rows }) => rows[0]?.machine)).toEqual(["there", null]);
});
