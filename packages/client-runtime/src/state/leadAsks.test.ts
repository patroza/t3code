import { EnvironmentId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { WorkflowRunsSnapshot } from "@t3tools/contracts/workflow";
import { LEAD_THREAD_TAG, ledByTag } from "@t3tools/shared/leadThreads";
import * as Layer from "effect/Layer";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { ThreadCommandQueue } from "./threadCommandQueue.ts";
import { createLeadThreadAtoms, leadActivityLabel, leadStatus } from "./leadThreads.ts";
import type { ThreadPendingUserInput } from "./threadRequests.ts";
import { v2Now, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { createEnvironmentThreadShellAtoms } from "./threadShell.ts";
import { resolveThreadListRowStatus, resolveThreadRequest } from "./threadStatus.ts";

const here = EnvironmentId.make("here");
const smart = EnvironmentId.make("smart");
const lead = { environmentId: here, threadId: ThreadId.make("lead") };
type Threads = Partial<Record<"here" | "smart", ReadonlyArray<OrchestrationV2ThreadShell>>>;

const thread = (id: string, over: Partial<OrchestrationV2ThreadShell> = {}) => ({
  ...v2ThreadShell,
  id: ThreadId.make(id),
  title: id,
  status: "completed" as const,
  ...over,
});
const under = (parent: string): Partial<OrchestrationV2ThreadShell> => ({
  creationSource: "mcp",
  lineage: {
    parentThreadId: ThreadId.make(parent),
    relationshipToParent: "subagent",
    rootThreadId: lead.threadId,
  },
});
const sentHereBy = (parent: string): Partial<OrchestrationV2ThreadShell> => ({
  delegatedFrom: { environmentId: here, threadId: ThreadId.make(parent), title: parent },
});
const running = { activeRunId: RunId.make("run"), latestRunId: RunId.make("run") };
const theLead = (over: Partial<OrchestrationV2ThreadShell> = {}) =>
  thread("lead", { tags: [LEAD_THREAD_TAG], ...over });

const question: ThreadPendingUserInput = {
  requestId: RuntimeRequestId.make("request"),
  createdAt: "",
  questions: [],
  responseCapability: "live",
  dismissible: false,
};

/** The real shell and lead atoms, over the rows each machine sends. */
const surfaces = (threads: Threads, options: { readonly smartOffline?: boolean } = {}) => {
  const environments = [here, smart];
  const snapshotAtom = Atom.family((id: EnvironmentId) =>
    Atom.make({
      threads: threads[id as "here" | "smart"] ?? [],
    } as unknown as OrchestrationV2ShellSnapshot),
  );
  const connectionPhaseAtom = Atom.family((id: EnvironmentId) =>
    Atom.make(options.smartOffline === true && id === smart ? undefined : ("connected" as const)),
  );
  type ShellInput = Parameters<typeof createEnvironmentThreadShellAtoms>[0];
  const shells = createEnvironmentThreadShellAtoms({
    catalogValueAtom: Atom.make({
      isReady: true,
      entries: new Map(environments.map((id) => [id, { enabled: true }])),
    }) as unknown as ShellInput["catalogValueAtom"],
    snapshotAtom,
    connectionPhaseAtom,
    shellStateAtom: (() => Atom.make(null)) as unknown as ShellInput["shellStateAtom"],
    threadFamilyAtom: (() => Atom.make(null)) as unknown as ShellInput["threadFamilyAtom"],
    hiddenThreadTagsAtom: () => Atom.make(null),
    threadGroupsEnabledAtom: () => Atom.make(true),
  });
  type LeadInput = Parameters<typeof createLeadThreadAtoms>[1];
  const waiting = {
    runs: [{ runId: "run-1", title: "DRY RUN of T3 release", parentRunId: null, startedAt: "" }],
    questions: [{ runId: "run-1" }],
  } as unknown as WorkflowRunsSnapshot;
  const leads = createLeadThreadAtoms(
    Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(EnvironmentRegistry, {} as EnvironmentRegistry["Service"]),
        Layer.succeed(ThreadCommandQueue, {} as ThreadCommandQueue["Service"]),
      ),
    ),
    {
      serverConfigsAtom: Atom.make(
        new Map(
          environments.map((id) => [
            id,
            { featureFlags: { leadThreads: true }, environment: { label: id } },
          ]),
        ),
      ) as unknown as LeadInput["serverConfigsAtom"],
      snapshotAtom,
      connectionPhaseAtom,
      descendantSubagentsAtom: shells.descendantSubagentsAtom,
      threadShellAtom: shells.quietThreadShellAtom,
      leadAsksAtom: shells.leadAsksAtom,
      snoozedLeadAsksAtom: shells.snoozedLeadAsksAtom,
      snoozedRequestsAtom: () => Atom.make(null),
      workflowsLiveAcross: () => Atom.make([{ result: AsyncResult.success(waiting) }]),
      threadStateAtom: () => Atom.make(AsyncResult.initial()),
      pendingRequestsAtom: (ref) =>
        Atom.make({
          approvals: [],
          userInputs: ref.threadId === lead.threadId ? [] : [question],
        }),
      ownRequestsAtom: () => Atom.make(null),
      visibleTurnItemsAtom: () => Atom.make([]),
      structureValueAtom: (_ref, select) => Atom.make(select(null)),
      scheduledTasksLive: () => Atom.make(AsyncResult.initial()),
      subagentsAtom: () => Atom.make({ subagents: [] }),
      linkedThreadViewAtom: () => Atom.make(AsyncResult.initial()),
    },
  );
  const registry = AtomRegistry.make();
  const row = registry.get(shells.threadShellAtom(lead))!;
  const counts = registry.get(leads.countsAtom(lead));
  return {
    row,
    counts,
    status: leadStatus(counts, leadActivityLabel(row), row),
    groups: registry.get(leads.childrenAtom(lead)).map(({ title, state }) => [title, state]),
    cards: registry.get(leads.cardsAtom(lead)),
    list: registry.get(shells.navigationThreadShellsAtom).map(({ id }) => id),
  };
};

// The user's phone, 25 December 2026, 18:39: the lead's child waits for a thread it started on
// another machine, and that thread waits for a workflow whose question only the user can answer.
it("shows what a thread two levels down on another machine waits for", () => {
  const { row, counts, status, groups, cards } = surfaces({
    here: [
      theLead(),
      thread("T3 release as a workflow you can try", { ...under("lead"), status: "waiting" }),
    ],
    smart: [
      thread("Install T3 release workflow on Smart", {
        ...sentHereBy("T3 release as a workflow you can try"),
        status: "waiting",
        pendingBackgroundTasks: [
          {
            taskId: "bjns3i9sp",
            kind: "command",
            description: "Check the dry run once a minute until it ends",
            awaited: true,
            needsUserAction: true,
          },
        ],
      }),
    ],
  });
  expect(resolveThreadListRowStatus(row)).toBe("input");
  expect(status.needsYou).toBe(true);
  expect(counts["needs-you"]).toBe(1);
  expect(groups).toEqual([["T3 release as a workflow you can try", "needs-you"]]);
  expect(cards).toMatchObject([
    {
      title: "Install T3 release workflow on Smart",
      machine: "smart",
      question: null,
      waitsFor: "Check the dry run once a minute until it ends",
      workflows: [{ runId: "run-1", title: "DRY RUN of T3 release" }],
    },
  ]);
});

const request = (kind: "user_input" | "command", over = {}) => ({
  pendingRuntimeRequest: { id: question.requestId, kind, createdAt: v2Now, ...over },
});
const REQUESTS = {
  "a question that blocks": { ...running, status: "waiting", ...request("user_input") },
  "a question that outlived its turn": request("user_input", { blocking: false }),
  "an ask_user card": request("user_input", { blocking: false, userOnly: true }),
  "an approval": { ...running, status: "waiting", ...request("command") },
  "a wait only the user can end": {
    status: "waiting",
    pendingBackgroundTasks: [
      { taskId: "t", kind: "command", description: "Sign in", needsUserAction: true },
    ],
  },
  nothing: { ...running, status: "running" },
} satisfies Record<string, Partial<OrchestrationV2ThreadShell>>;
type Asks = Partial<OrchestrationV2ThreadShell>;
const child = (over: Asks = {}) => thread("child", { ...under("lead"), ...over });
const PLACES: Record<string, (asks: Asks) => Threads> = {
  "the lead's thread": (asks) => ({ here: [theLead(), child(asks)] }),
  "a thread of its thread": (asks) => ({
    here: [theLead(), child(), thread("deep", { ...under("child"), ...asks })],
  }),
  "a thread of a thread that works": (asks) => ({
    here: [
      theLead(),
      child({ ...running, status: "running" }),
      thread("deep", { ...under("child"), ...asks }),
    ],
  }),
  "a thread under a lead that works": (asks) => ({
    here: [theLead({ ...running, status: "running" }), child(asks)],
  }),
  "a thread on another machine": (asks) => ({
    here: [theLead()],
    smart: [thread("far", { ...sentHereBy("lead"), ...asks })],
  }),
  "a thread another machine runs for its thread": (asks) => ({
    here: [theLead(), child()],
    smart: [thread("far", { ...sentHereBy("child"), ...asks })],
  }),
  "a thread put under it": (asks) => ({
    here: [theLead(), thread("moved", { tags: [ledByTag("lead")], ...asks })],
  }),
  "a thread of a lead put under it": (asks) => ({
    here: [
      theLead(),
      thread("second", { tags: [LEAD_THREAD_TAG, ledByTag("lead")] }),
      thread("deep", { ...under("second"), ...asks }),
    ],
  }),
};

it("says the same in the row, the line below it, the bar, the list and the cards", () => {
  for (const [place, threads] of Object.entries(PLACES)) {
    for (const [what, asks] of Object.entries(REQUESTS)) {
      const { row, counts, status, groups, cards } = surfaces(threads(asks));
      const needsUser = what !== "nothing";
      const says = {
        row: resolveThreadRequest(row) !== null,
        line: status.needsYou,
        counted: counts["needs-you"],
        listed: groups.some(([, state]) => state === "needs-you"),
      };
      expect([place, what, says]).toEqual([
        place,
        what,
        { row: needsUser, line: needsUser, counted: needsUser ? 1 : 0, listed: needsUser },
      ]);
      // Upstream shows approvals as cards of its own, except past another lead.
      const byUpstream = what === "an approval" && !/put under it/.test(place);
      expect([place, what, cards.length]).toEqual([place, what, needsUser && !byUpstream ? 1 : 0]);
    }
  }
});

it("counts a moved family as before, also a thread that still names the lead's old place", () => {
  const to = (environmentId: EnvironmentId, threadId: string) => ({
    state: "departed" as const,
    handoffId: "move",
    environmentId,
    threadId: ThreadId.make(threadId),
    label: environmentId,
    requestedAt: v2Now,
    departedAt: v2Now,
  });
  const from = (threadId: string) => ({
    environmentId: smart,
    threadId: ThreadId.make(threadId),
    label: "smart",
    movedAt: v2Now,
  });
  const oldLead = { environmentId: smart, threadId: ThreadId.make("old lead"), title: "lead" };
  const families = (claimed: boolean) =>
    surfaces({
      here: [
        theLead({ movedFrom: from("old lead") as never }),
        thread("asks", {
          ...REQUESTS["a question that blocks"],
          movedFrom: from("old asks") as never,
          delegatedFrom: oldLead,
          tags: [ledByTag("old lead")],
        }),
        thread("done", {
          movedFrom: from("old done") as never,
          delegatedFrom: { ...lead, title: "lead" },
          tags: [ledByTag("lead")],
        }),
      ],
      smart: [
        thread("old lead", {
          tags: [LEAD_THREAD_TAG],
          ...(claimed ? {} : { handoff: to(here, "lead") as never }),
        }),
        thread("old asks", { handoff: to(here, "asks") as never }),
        thread("old done", { handoff: to(here, "done") as never }),
      ],
    });
  const { row, counts, status, list } = families(false);
  expect(resolveThreadListRowStatus(row)).toBe("input");
  expect(status.needsYou).toBe(true);
  expect(counts["needs-you"]).toBe(1);
  // The copies left behind are no threads of their own.
  expect(list).toEqual(["lead"]);
  // That a lead only claims to come from there gives it none of the other's threads.
  expect(families(true).counts["needs-you"]).toBe(0);
});

it("says nothing anywhere about a machine this app has lost", () => {
  const { row, counts, status, cards } = surfaces(
    PLACES["a thread another machine runs for its thread"]!(REQUESTS["a question that blocks"]),
    { smartOffline: true },
  );
  expect(resolveThreadRequest(row)).toBeNull();
  expect([status.needsYou, counts["needs-you"], cards.length]).toEqual([false, 0, 0]);
});
