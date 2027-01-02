import {
  EnvironmentId,
  NodeId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { FRESH_START_TAG, LEAD_THREAD_TAG, ledByTag } from "@t3tools/shared/leadThreads";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { ThreadCommandQueue } from "./threadCommandQueue.ts";
import { captainMenuState, captainsFor, groupThreadsFor } from "./captain.ts";
import { threadKey } from "./entities.ts";
import { createLeadAsks } from "./leadAsks.ts";
import type { LinkedThreadView } from "../linkedThread.ts";
import { type EnvironmentThreadShell, presentThreadShell, type ThreadStructure } from "./models.ts";
import { deriveLatestThreadRun, deriveThreadRuntime } from "./threadExecution.ts";
import { isThreadWorking } from "./threadInbox.ts";

import {
  createLeadThreadAtoms,
  leadActivityLabel,
  leadBarSummary,
  type LeadChild,
  leadChildPresentation,
  leadChildReason,
  leadChildThreads,
  leadQueue,
  type LeadCard,
  leadCardPage,
  leadStatus,
  leadTimelineEntries,
  leadTurnItems,
  leadUpdatesLabel,
  stopsWithLead,
  withLeadPlacements,
  createLeadThreadMenu,
  withLeadRowEntries,
} from "./leadThreads.ts";
import {
  v2MessageRow,
  v2Now,
  v2Projection,
  v2ThreadId,
  v2ThreadShell,
} from "./orchestrationV2TestFixtures.ts";

// What an older server says: nothing about when the thread became a lead.
const idle = { isWorking: false, leadSince: null };
const working = { ...idle, isWorking: true };

const createdAt = "2026-12-25T12:00:00.000Z";
const user = { kind: "message", createdAt, message: { role: "user", createdBy: "user" } };
const wake = { kind: "message", createdAt, message: { role: "user", createdBy: "agent" } };
const reply = { kind: "message", createdAt, message: { role: "assistant" } };
const work = { kind: "work", createdAt, entry: { itemType: "command_execution" } };
const question = { kind: "work", createdAt, entry: { itemType: "user_input_request" } };
const failure = { kind: "work", createdAt, entry: { itemType: "error" } };
const sent = { kind: "sent-message", createdAt };

/** Who asks under a lead, from the rows of these machines. leadAsks.test.ts covers the rules. */
const asksOver = (threads: Record<string, ReadonlyArray<OrchestrationV2ThreadShell>>) => {
  type Children = Parameters<ReturnType<typeof createLeadAsks>["addLed"]>[0];
  const children: Children = new Map();
  const machines = Object.keys(threads).map((id) => EnvironmentId.make(id));
  const { asksAtom, addLed } = createLeadAsks({
    childrenByParentKeyAtom: () => Atom.make(children),
    environmentThreadsAtom: (id) => Atom.make(threads[id] ?? []),
    threadIndexAtom: (id) =>
      Atom.make(new Map((threads[id] ?? []).map((thread) => [thread.id, thread]))),
    environmentIds: () => machines,
    connectionPhaseAtom: () => Atom.make("connected" as const),
  });
  for (const environmentId of machines) {
    for (const thread of threads[environmentId] ?? []) {
      const { parentThreadId: threadId } = thread.lineage;
      const parent = threadId === null ? thread.delegatedFrom : { environmentId, threadId };
      if (parent !== undefined) {
        const key = threadKey(parent);
        children.set(key, [...(children.get(key) ?? []), { environmentId, thread }]);
      }
      addLed(children, environmentId, thread);
    }
  }
  return asksAtom;
};

it("shows a lead's messages, questions and errors, and hides its own work", () => {
  expect(
    leadTimelineEntries(
      [user, reply, work, sent, reply, wake, work, reply, question, failure],
      idle,
    ),
  ).toEqual([user, sent, question, failure]);
});

it("falls back to the last reply when a finished turn sent the user nothing", () => {
  const last = { ...reply };
  expect(leadTimelineEntries([user, reply, work, last], idle)).toEqual([user, last]);
  expect(leadTimelineEntries([user, reply, work, last], working)).toEqual([user]);
  expect(leadTimelineEntries([user, sent, wake, reply], idle)).toEqual([user, sent]);
});

it("never shows a lead's notes, however little of its history is loaded", () => {
  const at = (hour: number, role: string, runId: string, createdBy?: string) => ({
    kind: "message",
    createdAt: `2026-12-25T${hour}:00:00.000Z`,
    message: { role, runId, createdBy, text: "Nothing new for the user." },
  });
  const lead = { isWorking: false, leadSince: Date.parse("2026-12-25T11:30:00.000Z") };
  // Only turns its threads started, and no message to the user among them.
  const woken = [
    at(12, "user", "2", "agent"),
    at(12, "assistant", "2"),
    at(13, "user", "3", "agent"),
    at(13, "assistant", "3"),
  ];
  expect(leadTimelineEntries(woken, lead)).toEqual([]);

  // Before it was a lead, that is how it reported, with or without `send_to_user`.
  const earlier = [at(11, "user", "1", "agent"), at(11, "assistant", "1")];
  const message = { ...sent, createdAt: "2026-12-25T10:00:00.000Z", runId: "0" };
  expect(leadTimelineEntries([message, ...earlier, ...woken], lead)).toEqual([message, earlier[1]]);

  // A lead that forgot `send_to_user` still answers, but not with the note of a later turn.
  const ask = at(14, "user", "4", "user");
  const answer = at(14, "assistant", "4");
  expect(leadTimelineEntries([...woken, ask, answer], lead)).toEqual([ask, answer]);
  expect(
    leadTimelineEntries([ask, at(15, "user", "5", "agent"), at(15, "assistant", "5")], lead),
  ).toEqual([ask]);
});

it("keeps what each turn answered before the thread became a lead", () => {
  const inRun = (role: string, runId: string, createdBy?: string) => ({
    kind: "message",
    createdAt,
    message: { role, runId, createdBy },
  });
  const ask = inRun("user", "1", "user");
  const progress = inRun("assistant", "1");
  const answer = inRun("assistant", "1");
  const report = inRun("assistant", "2");
  const asked = { ...question, entry: { ...question.entry, runId: "3" } };
  const told = { ...sent, runId: "4" };
  const note = inRun("assistant", "4");
  const silentWake = inRun("assistant", "5");
  const before = [ask, progress, work, answer, wake, report];
  expect(leadTimelineEntries(before, idle)).toEqual([ask, answer, report]);
  expect(leadTimelineEntries([...before, asked, told, note, silentWake], idle)).toEqual([
    ask,
    answer,
    report,
    asked,
    told,
  ]);
});

const child = (over: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell => ({
  ...v2ThreadShell,
  id: ThreadId.make("child"),
  lineage: {
    rootThreadId: v2ThreadId,
    parentThreadId: v2ThreadId,
    relationshipToParent: "subagent",
  },
  ...over,
});

it("groups the lead's threads by what they need", () => {
  const running = { activeRunId: RunId.make("run"), latestRunId: RunId.make("run") };
  const asking = child({
    ...running,
    status: "waiting",
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("request"),
      kind: "user_input",
      createdAt: v2Now,
    },
  });
  const shown = (thread: OrchestrationV2ThreadShell) =>
    leadChildPresentation(EnvironmentId.make("here"), thread);
  expect(shown(asking).state).toBe("needs-you");
  // Asked without waiting, or left over from a restart: the turn is over, the question is not.
  const outlived = child({
    status: "completed",
    pendingRuntimeRequest: { ...asking.pendingRuntimeRequest!, blocking: false },
  });
  expect(shown(outlived).state).toBe("needs-you");
  expect(shown(child({ ...running, status: "running" })).state).toBe("working");
  expect(shown(child({ status: "failed", latestRunId: RunId.make("run") }))).toMatchObject({
    state: "open",
    mark: "failed",
  });
  // A finished thread stays open, for its review, until the server settles it.
  expect(shown(child({ status: "completed" }))).toMatchObject({ state: "open", mark: "done" });
  expect(shown(child({ status: "completed", settledOverride: "settled" }))).toMatchObject({
    state: "settled",
    receded: true,
  });
  const native = child({ creationSource: "provider" });
  expect(leadChildThreads(v2ThreadId, [asking, native])).toEqual([asking]);
});

const watch = {
  taskId: "pull-request-watch:github.com/acme/shop#894",
  kind: "monitor",
  description: "Watching pull request #894",
} as const;

type PullRequestLink = NonNullable<OrchestrationV2ThreadShell["pullRequests"]>[number];
const pullRequest = (
  number: number,
  snapshot: Partial<NonNullable<PullRequestLink["snapshot"]>> | null,
  over: Partial<PullRequestLink> = {},
): PullRequestLink => ({
  host: "github.com",
  repository: "acme/shop",
  number,
  url: `https://github.com/acme/shop/pull/${number}`,
  source: "created",
  linkedAt: "2026-12-24T00:00:00.000Z",
  snapshot:
    snapshot === null
      ? null
      : {
          state: "open",
          title: "Free shipping",
          headBranch: "shipping",
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: "2026-12-24T00:00:00.000Z",
          ...snapshot,
        },
  stack: null,
  ...over,
});

const reasonOf = (over: Partial<OrchestrationV2ThreadShell>) => {
  const thread = child({ status: "completed", latestRunId: RunId.make("run"), ...over });
  const presentation = leadChildPresentation(EnvironmentId.make("here"), thread);
  const reason = leadChildReason(thread, presentation);
  return [presentation.state, presentation.mark, reason === null ? null : reason(mSource)];
};

it("counts a thread that waits as working, and says what it waits for", () => {
  const server = { taskId: "server", kind: "command", description: "pnpm dev" } as const;
  const build = { taskId: "build", kind: "command", description: "pnpm build" } as const;
  expect(reasonOf({ pendingBackgroundTasks: [{ ...watch, awaited: true }, server] })).toEqual([
    "working",
    "waiting",
    "Waiting on #894",
  ]);
  // The server left running is not what it waits for.
  expect(reasonOf({ pendingBackgroundTasks: [server, { ...build, awaited: true }] })).toEqual([
    "working",
    "waiting",
    "Waiting · pnpm build",
  ]);
  expect(reasonOf({ pendingBackgroundTasks: [server] })).toEqual([
    "open",
    "done",
    "Running · pnpm dev",
  ]);
});

it("says why a finished thread is still open", () => {
  const reason = (...pullRequests: ReadonlyArray<PullRequestLink>) =>
    reasonOf({ pullRequests: [...pullRequests] })[2];
  expect(reason()).toBe("Nothing open");
  expect(reason(pullRequest(1, { state: "merged" }))).toBe("Nothing open");
  expect(reason(pullRequest(1, {}, { source: "stack-dismissed" }))).toBe("Nothing open");
  expect(reason(pullRequest(1, null))).toBe("PR #1 open");
  expect(reason(pullRequest(1, { reviewDecision: null, checksState: "passing" }))).toBe(
    "PR #1 checks passed",
  );
  expect(reason(pullRequest(1, { reviewDecision: "review-required" }))).toBe("PR #1 in review");
  expect(
    reason(pullRequest(1, { reviewDecision: "review-required", checksState: "pending" })),
  ).toBe("PR #1 checks running");
  expect(reason(pullRequest(1, {}), pullRequest(2, {}))).toBe("PR #1 open · 1 more open");
  // Its own pull request, not the rest of the stack or one it only mentions.
  expect(
    reason(pullRequest(1, {}, { source: "stack" }), pullRequest(2, {}, { source: "agent" })),
  ).toBe("PR #1 open · 1 more open");
  expect(
    reason(
      pullRequest(1, {}, { source: "stack" }),
      pullRequest(2, {}),
      pullRequest(3, {}, { source: "agent" }),
    ),
  ).toBe("PR #2 open");
  expect(reasonOf({ status: "failed" })).toEqual(["open", "failed", "Failed"]);
  expect(reasonOf({ settledOverride: "settled" })).toEqual(["settled", "done", null]);
});

it("is ready to merge only when the host would merge every pull request of its own", () => {
  const green = {
    checksState: "passing",
    reviewDecision: "approved",
    mergeability: "mergeable",
    mergeAllowed: true,
  } as const;
  const shown = (...pullRequests: ReadonlyArray<PullRequestLink>) =>
    reasonOf({ pullRequests: [...pullRequests] });
  const ready = pullRequest(1, green);
  expect(shown(ready)).toEqual(["ready", "ready", "PR #1 checks passed"]);
  // No review rule and no checks: the host still says nothing is missing.
  expect(shown(pullRequest(1, { ...green, reviewDecision: null, checksState: null }))).toEqual([
    "ready",
    "ready",
    "PR #1 has no checks",
  ]);
  const missing: ReadonlyArray<readonly [Parameters<typeof pullRequest>[1], string]> = [
    [{ ...green, mergeability: "conflicting", checksState: "failing" }, "PR #1 has conflicts"],
    [{ ...green, checksState: "failing" }, "PR #1 checks failing"],
    [{ ...green, reviewDecision: "changes-requested" }, "PR #1 changes requested"],
    [{ ...green, isDraft: true }, "PR #1 is a draft"],
    [{ ...green, checksState: "pending" }, "PR #1 checks running"],
    [{ ...green, reviewDecision: "review-required" }, "PR #1 in review"],
    [{ ...green, mergeAllowed: false }, "PR #1 can't merge yet"],
    // An older server or another host does not say whether required checks are missing.
    [{ ...green, mergeAllowed: undefined }, "PR #1 checks passed"],
    [{ ...green, mergeability: "unknown" }, "PR #1 checks passed"],
  ];
  for (const [snapshot, label] of missing) {
    expect(shown(pullRequest(1, snapshot))).toEqual(["open", "done", label]);
  }

  expect(shown(ready, pullRequest(2, green))).toEqual(["ready", "ready", "2 pull requests ready"]);
  expect(shown(ready, pullRequest(2, { ...green, checksState: "pending" }))).toEqual([
    "open",
    "done",
    "1 of 2 ready · PR #2 checks running",
  ]);
  // The rest of its stack does not hold it back, and what it only reviews or mentions is not its.
  expect(shown(ready, pullRequest(2, { isDraft: true }, { source: "stack" }))[0]).toBe("ready");
  expect(shown(pullRequest(1, green, { source: "agent", reviewTarget: true }))[0]).toBe("open");
  expect(shown(pullRequest(1, green, { source: "agent" }))[0]).toBe("open");

  const over = { pullRequests: [ready] };
  expect(reasonOf({ ...over, status: "failed" }).slice(0, 2)).toEqual(["open", "failed"]);
  expect(reasonOf({ ...over, status: "running", activeRunId: RunId.make("run") })[0]).toBe(
    "working",
  );
  expect(reasonOf({ ...over, settledOverride: "settled" })[0]).toBe("settled");
});

it("stops only the threads that run or ask on the lead's behalf", () => {
  const row = (over: Partial<LeadChild>) =>
    ({ mark: "working", readOnly: false, linked: false, ...over }) as LeadChild;
  expect([row({}), row({ mark: "needs-you" })].every(stopsWithLead)).toBe(true);
  expect(
    [row({ mark: "waiting" }), row({ linked: true }), row({ readOnly: true })].some(stopsWithLead),
  ).toBe(false);
});

it("filters a mobile feed's turn items by the same rules", () => {
  const row = (text: string, over: object): OrchestrationV2ProjectedTurnItem => {
    const base = v2MessageRow(text, 1);
    return { ...base, item: { ...base.item, ...over } } as OrchestrationV2ProjectedTurnItem;
  };
  const tool = (text: string, toolName: string, output: unknown) =>
    row(text, { type: "dynamic_tool", toolName, input: {}, output });
  const ask = v2MessageRow("ask", 1);
  const childDone = row("child done", { createdBy: "agent" });
  const answer = row("answer", { type: "assistant_message", streaming: false });
  const delegated = tool("delegated", "mcp__t3-code__delegate_task", { taskId: "task" });
  const message = tool("message", "mcp__t3-code__send_to_user", { sentMessage: "Started two" });

  expect(leadTurnItems([ask, delegated, message, answer, childDone], idle)).toEqual([ask, message]);
  expect(leadTurnItems([ask, delegated, answer], working)).toEqual([ask]);
  // T3 Code sends a check-in in the user's name, and one without news leaves no trace.
  const checkIn = row("check in", { scheduledTaskId: "lead-check-in:lead" });
  expect(leadTurnItems([checkIn, answer], { ...idle, leadSince: 0 })).toEqual([]);
  expect(leadTurnItems([ask, delegated, answer], idle)).toEqual([ask, answer]);
});

it("says what needs the user before what is at work", () => {
  const counts = { "needs-you": 0, ready: 1, working: 2, open: 1, settled: 1 };
  const row = presentThreadShell(EnvironmentId.make("here"), v2ThreadShell);
  const asking = { ...row, pendingSubagentRequest: "user_input" as const };
  expect(leadStatus({ ...counts, "needs-you": 1 }, "", asking).needsYou).toBe(true);
  expect(leadStatus(counts, "", row).needsYou).toBe(false);

  const bar = (
    over: Partial<typeof counts>,
    lead: typeof row | null = row,
    questions = over["needs-you"] ?? 0,
  ) => {
    const rows = Object.entries({ ...counts, ...over }).flatMap(([state, count]) =>
      Array.from({ length: count }, () => ({ state: state as keyof typeof counts })),
    );
    const { parts, spoken } = leadBarSummary(rows, questions, lead, mSource);
    return [parts.map(({ text }) => text).join(""), spoken];
  };
  const none = { ready: 0, working: 0, open: 0, settled: 0 };
  expect(bar({ "needs-you": 1 })).toEqual([
    "1 needs you · 2 working · 2 active · 6 threads",
    "1 waiting for you, 2 threads working, 2 threads active, 6 threads in total",
  ]);
  // One thread with two open questions: the number is that of the lead's row.
  expect(bar({ ...none, "needs-you": 1 }, null, 2)).toEqual([
    "2 need you · 1 thread",
    "2 waiting for you, 1 thread in total",
  ]);
  // The lead asks something itself, so no thread in the list does.
  expect(bar({}, asking)[0]).toBe("Needs you · 2 working · 2 active / 5");
  expect(bar({ ...none, settled: 3 })[0]).toBe("No threads working / 3");
  expect(bar(none)[0]).toBe("No threads yet");
});

it("tells a lead that waits for something from one that is idle", () => {
  const lead = (
    ...pendingBackgroundTasks: NonNullable<OrchestrationV2ThreadShell["pendingBackgroundTasks"]>
  ) => leadActivityLabel({ runtime: null, pendingBackgroundTasks });
  const child = { taskId: "child", kind: "subagent", description: "Child" } as const;
  const idle = lead();
  // A watch that holds nothing is not something the lead waits for.
  expect(lead(watch)).toBe(idle);
  expect(lead({ ...watch, awaited: true })).not.toBe(idle);
  expect(lead({ ...watch, awaited: true }, child)).toBe(lead(child));
});

it("pages the cards around, from the first when the selected one is gone", () => {
  const cards = ["a", "b", "c"].map((id) => ({ id }) as LeadCard);
  expect(leadCardPage([], null)).toBeNull();
  expect(leadCardPage(cards, "gone")).toMatchObject({ card: { id: "a" }, position: 1, count: 3 });
  expect(leadCardPage(cards, "c")).toMatchObject({ previousId: "b", nextId: "a" });
  const long = cards.map((card) =>
    card.id === "b" ? { ...card, unshown: { reason: "unloaded" as const, count: 9 } } : card,
  );
  expect(leadCardPage(long, "b")).toMatchObject({ position: "2–10", count: 11 });
  expect(leadCardPage(long, "c")).toMatchObject({ position: 11, count: 11 });
});

it("lists threads on linked machines, and answers only where this app is connected", () => {
  const here = EnvironmentId.make("here");
  const laptop = EnvironmentId.make("laptop");
  const vps = EnvironmentId.make("vps");
  const lead = { environmentId: here, threadId: v2ThreadId };
  const request = {
    id: RuntimeRequestId.make("request"),
    kind: "user_input" as const,
    createdAt: v2Now,
  };
  const delegated = (id: string, leadId: ThreadId): OrchestrationV2ThreadShell => ({
    ...v2ThreadShell,
    id: ThreadId.make(id),
    title: id,
    delegatedFrom: { environmentId: here, threadId: leadId, title: "Lead" },
    activeRunId: RunId.make("run"),
    latestRunId: RunId.make("run"),
    status: "waiting",
    pendingRuntimeRequest: request,
  });
  const task = (environmentId: EnvironmentId, threadId: string, status: string) =>
    ({
      id: NodeId.make(`${environmentId}:${threadId}`),
      childThreadId: null,
      remoteChild: { environmentId, threadId: ThreadId.make(threadId), label: environmentId },
      title: threadId,
      status,
      startedAt: v2Now,
      updatedAt: v2Now,
    }) as unknown as OrchestrationV2Subagent;
  const withWait = (moved: OrchestrationV2Subagent) => ({
    ...moved,
    remoteChild: { ...moved.remoteChild!, waits: { reason: "offline" as const, machine: "vps" } },
  });
  const relayed = (open: OrchestrationV2Subagent) => ({
    ...open,
    result: null,
    remoteChild: { ...open.remoteChild!, relayed: true },
  });
  const threads: Record<string, ReadonlyArray<OrchestrationV2ThreadShell>> = {
    here: [{ ...v2ThreadShell, tags: [LEAD_THREAD_TAG] }],
    laptop: [delegated("answerable", v2ThreadId), delegated("other lead's", ThreadId.make("x"))],
  };
  const asked = [
    {
      requestId: request.id,
      questions: [],
      createdAt: "",
      responseCapability: "live" as const,
      dismissible: false,
    },
  ];
  const linkedReads: Array<string> = [];
  type ServerConfigs = Atom.Type<Parameters<typeof createLeadThreadAtoms>[1]["serverConfigsAtom"]>;
  const config = (label: string) =>
    [
      EnvironmentId.make(label),
      { featureFlags: { leadThreads: true }, environment: { label } },
    ] as const;
  const atoms = createLeadThreadAtoms(
    Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(EnvironmentRegistry, {} as EnvironmentRegistry["Service"]),
        Layer.succeed(ThreadCommandQueue, {} as ThreadCommandQueue["Service"]),
      ),
    ),
    {
      serverConfigsAtom: Atom.make(
        new Map([config("here"), config("laptop"), config("attic")]) as unknown as ServerConfigs,
      ),
      snapshotAtom: (id) =>
        Atom.make({ threads: threads[id] ?? [] } as unknown as OrchestrationV2ShellSnapshot),
      descendantSubagentsAtom: () => Atom.make([]),
      // The lead went from the attic to the laptop, and from there to this machine.
      threadShellAtom: ({ threadId }) =>
        Atom.make({
          createdAt: DateTime.formatIso(DateTime.subtract(v2Now, { hours: 1 })),
          movedFrom:
            threadId === "before"
              ? { environmentId: EnvironmentId.make("attic"), threadId: ThreadId.make("first") }
              : threadId === "first"
                ? undefined
                : { environmentId: laptop, threadId: ThreadId.make("before") },
        } as EnvironmentThreadShell),
      threadStateAtom: () => Atom.make(AsyncResult.initial()),
      ownRequestsAtom: () => Atom.make({ approvals: [], userInputs: asked }),
      pendingRequestsAtom: () => Atom.make({ approvals: [], userInputs: asked }),
      connectionPhaseAtom: (id) => Atom.make(id === vps ? undefined : ("connected" as const)),
      visibleTurnItemsAtom: () => Atom.make([]),
      structureValueAtom: (_ref, select) => Atom.make(select(null)),
      leadAsksAtom: asksOver(threads),
      snoozedLeadAsksAtom: () => Atom.make([]),
      snoozedRequestsAtom: () => Atom.make(null),
      workflowsLiveAcross: () => Atom.make([]),
      scheduledTasksLive: () => Atom.make(AsyncResult.initial()),
      subagentsAtom: () =>
        Atom.make({
          subagents: [
            task(laptop, "answerable", "running"),
            withWait(task(vps, "finished", "completed")),
            task(vps, "readable", "completed"),
            relayed(task(vps, "readable", "running")),
            {
              ...relayed(task(vps, "older", "running")),
              startedAt: DateTime.subtract(v2Now, { hours: 2 }),
            },
          ],
        }),
      linkedThreadViewAtom: ({ input }) => {
        linkedReads.push(input.threadId);
        const projection = {
          ...v2Projection,
          turnItems: [{ type: "user_input_request", requestId: request.id, questions: [] }],
          runtimeRequests: [
            { ...request, status: "pending", responseCapability: { type: "live" } },
          ],
        };
        return Atom.make(
          AsyncResult.success({ thread: { projection } } as unknown as LinkedThreadView),
        );
      },
    },
  );
  const registry = AtomRegistry.make();
  const children = registry.get(atoms.childrenAtom(lead));
  const reasonOf = (title: string) =>
    children.find((child) => child.title === title)?.reason?.(mSource);
  const needsOf = (title: string) =>
    children.find((child) => child.title === title)?.needs?.(mSource);
  // It does not know yet where its lead moved, and the list says which machine is waited for.
  expect(reasonOf("finished")).toBe("Waiting for vps");
  // The copy this lead left on the laptop passes that answer on. What it brought there from the
  // attic takes the same way back.
  expect(needsOf("readable")).toBe("laptop must stay on until this is done");
  expect(needsOf("older")).toBe("These machines must stay on until this is done: laptop, attic");
  expect(
    children.map(({ title, state, machine, readOnly }) => [title, state, machine, readOnly]),
  ).toEqual([
    ["older", "needs-you", "vps", true],
    ["answerable", "needs-you", "laptop", false],
    ["finished", "settled", "vps", true],
    ["readable", "needs-you", "vps", true],
  ]);
  expect(registry.get(atoms.cardsAtom(lead))).toMatchObject([
    { title: "answerable", thread: { environmentId: laptop }, question: { requestId: request.id } },
  ]);
  // A finished thread is not worth a stream over the link.
  expect(linkedReads).toEqual(["readable", "older"]);
  expect(registry.get(atoms.countsAtom(lead))["needs-you"]).toBe(1);
});

const leadAtoms = (
  threads: Record<string, ReadonlyArray<OrchestrationV2ThreadShell>>,
  structure: Atom.Atom<ThreadStructure | null> = Atom.make(null),
) => {
  type ServerConfigs = Atom.Type<Parameters<typeof createLeadThreadAtoms>[1]["serverConfigsAtom"]>;
  const config = (label: string) =>
    [
      EnvironmentId.make(label),
      { featureFlags: { leadThreads: true }, environment: { label } },
    ] as const;
  return createLeadThreadAtoms(
    Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(EnvironmentRegistry, {} as EnvironmentRegistry["Service"]),
        Layer.succeed(ThreadCommandQueue, {} as ThreadCommandQueue["Service"]),
      ),
    ),
    {
      serverConfigsAtom: Atom.make(
        new Map([config("here"), config("vps")]) as unknown as ServerConfigs,
      ),
      snapshotAtom: (id) =>
        Atom.make({ threads: threads[id] ?? [] } as unknown as OrchestrationV2ShellSnapshot),
      descendantSubagentsAtom: () => Atom.make([]),
      threadStateAtom: () => Atom.make(AsyncResult.initial()),
      ownRequestsAtom: () => Atom.make(null),
      pendingRequestsAtom: () => Atom.make(null),
      connectionPhaseAtom: () => Atom.make("connected" as const),
      visibleTurnItemsAtom: () => Atom.make([]),
      structureValueAtom: (_ref, select) => Atom.make((get) => select(get(structure))),
      leadAsksAtom: asksOver(threads),
      snoozedLeadAsksAtom: () => Atom.make([]),
      snoozedRequestsAtom: () => Atom.make(null),
      workflowsLiveAcross: () => Atom.make([]),
      scheduledTasksLive: () => Atom.make(AsyncResult.initial()),
      subagentsAtom: () => Atom.make({ subagents: [] }),
      threadShellAtom: (ref) => {
        const shell = threads[ref.environmentId]?.find(({ id }) => id === ref.threadId);
        return Atom.make(shell ? presentThreadShell(ref.environmentId, shell) : null);
      },
      linkedThreadViewAtom: () => Atom.make(AsyncResult.initial()),
    },
  );
};

it("lists threads put under a lead on any machine, and offers only leads that make sense", () => {
  const here = EnvironmentId.make("here");
  const thread = (
    id: string,
    tags: ReadonlyArray<string>,
    over = {},
  ): OrchestrationV2ThreadShell => ({
    ...v2ThreadShell,
    id: ThreadId.make(id),
    title: id,
    tags: [...tags],
    ...over,
  });
  const settled = { status: "completed", settledOverride: "settled" } as const;
  const threads: Record<string, ReadonlyArray<OrchestrationV2ThreadShell>> = {
    here: [
      thread("top", [LEAD_THREAD_TAG]),
      thread("child lead", [LEAD_THREAD_TAG, ledByTag("top")], settled),
      thread("moved", [ledByTag("top")], settled),
      thread("unrelated", ["mine"]),
      thread("subagent", [], {
        lineage: { ...v2ThreadShell.lineage, relationshipToParent: "subagent" },
      }),
    ],
    vps: [
      thread("far away", [ledByTag("top")], settled),
      thread("asks", [ledByTag("child lead")], {
        delegatedFrom: { environmentId: here, threadId: ThreadId.make("child lead"), title: "" },
        activeRunId: RunId.make("run"),
        latestRunId: RunId.make("run"),
        status: "waiting",
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("request"),
          kind: "user_input",
          createdAt: v2Now,
        },
      }),
    ],
  };
  const atoms = leadAtoms(threads);
  const registry = AtomRegistry.make();
  const lead = { environmentId: here, threadId: ThreadId.make("top") };
  const listed = registry
    .get(atoms.childrenAtom(lead))
    .map(({ title, state, machine, linked }) => [title, state, machine, linked]);
  // The child lead asks for the thread under it, wherever that one runs.
  expect(listed.sort()).toEqual([
    ["child lead", "needs-you", null, true],
    ["far away", "settled", "vps", true],
    ["moved", "settled", null, true],
  ]);
  expect(registry.get(atoms.countsAtom(lead))).toMatchObject({ "needs-you": 1, settled: 2 });

  const choices = (threadId: string, environmentId = here) =>
    registry
      .get(atoms.placementAtom({ environmentId, threadId: ThreadId.make(threadId) }))
      .choices.map(({ title, current }) => [title, current]);
  expect(choices("moved")).toEqual([["top", true]]);
  // Not under itself, nor under a lead it already leads.
  expect(choices("top")).toEqual([]);

  const actions = (threadId: string) => {
    const offered = registry.get(
      atoms.actionsAtom({ environmentId: here, threadId: ThreadId.make(threadId) }),
    );
    return [offered.toggle, offered.leads.map(({ title }) => title), offered.canTakeOut];
  };
  expect(actions("unrelated")).toEqual(["make", ["top"], false]);
  expect(actions("top")).toEqual(["stop", [], false]);
  // No way to put it where it already is.
  expect(actions("child lead")).toEqual(["stop", [], true]);
  expect(actions("subagent")).toEqual([null, [], false]);
});

it("drops turns that end with a lone mark", () => {
  const said = (text: string) => ({
    kind: "message",
    createdAt,
    message: { role: "assistant", text },
  });
  expect(leadTimelineEntries([user, said("Done."), user, said("·")], idle)).toEqual([
    user,
    said("Done."),
    user,
  ]);
});

it("keeps a lead in Working while its threads work, and out of it with news for the user", () => {
  const here = EnvironmentId.make("here");
  const thread = (id: string, over: Partial<OrchestrationV2ThreadShell> = {}) => ({
    ...v2ThreadShell,
    id: ThreadId.make(id),
    status: "completed" as const,
    latestRunId: RunId.make("run"),
    latestRunCompletedAt: v2Now,
    lastVisitedAt: v2Now,
    ...over,
  });
  const running = { activeRunId: RunId.make("run"), status: "running" as const };
  const later = DateTime.add(v2Now, { minutes: 1 });
  const placed = (
    lead: Partial<OrchestrationV2ThreadShell>,
    moved: Partial<OrchestrationV2ThreadShell>,
    machine = "vps",
  ) => {
    const top = thread("top", { tags: [LEAD_THREAD_TAG], ...lead });
    const child = thread("moved", { tags: [ledByTag("top")], ...moved });
    const atoms = leadAtoms(
      machine === "here" ? { here: [top, child], vps: [] } : { here: [top], vps: [child] },
    );
    const { isWorking, queuedThreadKeys } = withLeadPlacements(
      AtomRegistry.make().get(atoms.placementsAtom),
      { isWorking: isThreadWorking },
    );
    if (queuedThreadKeys?.has("here:top")) return "returning";
    return isWorking(presentThreadShell(here, top)) ? "working" : "active";
  };
  const asks = {
    ...running,
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("request"),
      kind: "user_input" as const,
      createdAt: later,
    },
  };
  expect(placed({}, running, "here")).toBe("working");
  expect(placed({}, running)).toBe("working");
  expect(placed({}, {})).toBe("active");
  expect(placed({}, asks)).toBe("active");
  expect(placed({ status: "failed", latestRunCompletedAt: later }, running)).toBe("active");
  // Its message is unread, even after a later turn that said nothing.
  const quiet = { latestRunQuiet: true, latestRunCompletedAt: DateTime.add(later, { minutes: 1 }) };
  expect(placed({ ...quiet, leadSpokeAt: v2Now }, running)).toBe("working");
  expect(placed({ ...quiet, leadSpokeAt: later }, running)).toBe("active");

  const settled = (settledAt: DateTime.Utc) => ({ settledOverride: "settled" as const, settledAt });
  expect(placed(settled(v2Now), asks)).toBe("returning");
  // The user settled it knowing that question.
  expect(placed(settled(DateTime.add(later, { minutes: 1 })), asks)).toBe("active");
});

it("does not move a lead's row when the user opens it, only when the lead itself changes", () => {
  const here = EnvironmentId.make("here");
  const at = (minutes: number) => DateTime.add(v2Now, { minutes });
  const child = {
    ...v2ThreadShell,
    id: ThreadId.make("child"),
    tags: [ledByTag("top")],
    activeRunId: RunId.make("child-run"),
    status: "running" as const,
  };
  let shell: OrchestrationV2ThreadShell = {
    ...v2ThreadShell,
    id: ThreadId.make("top"),
    tags: [LEAD_THREAD_TAG],
    leadSince: v2Now,
    status: "completed",
    latestRunId: RunId.make("run-0"),
    latestRunCompletedAt: v2Now,
    latestRunQuiet: true,
    lastVisitedAt: v2Now,
  };
  const placements = AtomRegistry.make().get(
    leadAtoms({ here: [shell, child], vps: [] }).placementsAtom,
  );
  const after = (change: Partial<OrchestrationV2ThreadShell>) => {
    shell = { ...shell, ...change };
    const { isWorking } = withLeadPlacements(placements, { isWorking: isThreadWorking });
    return isWorking(presentThreadShell(here, shell)) ? "working" : "active";
  };
  const starts = (run: string, minute: number) =>
    after({
      latestRunId: RunId.make(run),
      activeRunId: RunId.make(run),
      status: "running",
      latestRunQuiet: false,
      latestRunRequestedAt: at(minute),
      latestRunCompletedAt: null,
    });
  const ends = (minute: number, change: Partial<OrchestrationV2ThreadShell> = {}) =>
    after({
      activeRunId: null,
      status: "completed",
      latestRunCompletedAt: at(minute),
      latestRunQuiet: true,
      ...change,
    });
  const opens = (minute: number) => after({ lastVisitedAt: at(minute) });

  expect(after({})).toBe("working");
  expect(starts("run-1", 1)).toBe("working");
  expect(ends(2, { leadSpokeAt: at(2), latestRunQuiet: false })).toBe("active");
  expect(opens(3)).toBe("active");
  expect(opens(4)).toBe("active");
  // A real start, and an end without a word.
  expect(starts("run-2", 5)).toBe("working");
  expect(opens(6)).toBe("working");
  expect(ends(7)).toBe("working");
  expect(opens(8)).toBe("working");

  // The message is still unread when later turns run, and is read during one of them.
  expect(starts("run-3", 9)).toBe("working");
  expect(after({ leadSpokeAt: at(10) })).toBe("active");
  expect(ends(11)).toBe("active");
  expect(starts("run-4", 12)).toBe("active");
  expect(opens(13)).toBe("active");
  expect(ends(14)).toBe("active");
  expect(starts("run-5", 15)).toBe("working");

  // Its user answers into the running turn.
  expect(after({ leadSpokeAt: at(16) })).toBe("active");
  expect(opens(17)).toBe("active");
  expect(after({ latestUserAuthoredMessageAt: at(18) })).toBe("working");

  // A failure stays where it is as well, once seen.
  expect(ends(19, { status: "failed", latestRunQuiet: false })).toBe("active");
  expect(opens(20)).toBe("active");
  expect(starts("run-6", 21)).toBe("working");

  // Before a check-in the server notes the last turn as a result, also one without a word.
  expect(ends(22)).toBe("working");
  expect(after({ lastResultAt: at(22) })).toBe("working");
});

it("shows only the user's own queued messages in a lead, in their order", () => {
  const queued = (id: string, createdBy: string, scheduledTaskId?: string) => ({
    id,
    message: { createdBy, ...(scheduledTaskId ? { scheduledTaskId } : {}) },
  });
  const queue = {
    canSendNow: true,
    queuedRuns: [
      queued("child result", "agent"),
      queued("first", "user"),
      queued("schedule", "user", "task"),
      queued("restart note", "system"),
      queued("second", "user"),
      { id: "not loaded", message: undefined },
    ],
  };
  const shown = leadQueue(queue, "working");
  expect(shown.queuedRuns.map(({ id }) => id)).toEqual(["first", "second", "not loaded"]);
  expect(shown.canSendNow).toBe(true);
  expect(leadQueue(queue, "all")).toBe(queue);
});

it("says when updates a lead's view leaves out are on hold or stuck", () => {
  let now = 1_800_000_000_000;
  vi.useFakeTimers({ now });
  onTestFinished(() => void vi.useRealTimers());
  const environmentId = EnvironmentId.make("here");
  const lead = { environmentId, threadId: ThreadId.make("lead") };
  const structure = Atom.make<ThreadStructure | null>(null);
  const atoms = leadAtoms(
    { here: [{ ...v2ThreadShell, id: lead.threadId, tags: [LEAD_THREAD_TAG] }] },
    structure,
  );
  const registry = AtomRegistry.make();
  const updates = atoms.updatesAtom(lead);
  onTestFinished(registry.mount(updates));
  const minutesAgo = (minutes: number) => DateTime.makeUnsafe(now - minutes * 60_000);
  const show = (input: {
    readonly active?: boolean;
    readonly endedAgo?: number;
    readonly queued: ReadonlyArray<{
      readonly by: string;
      readonly ago: number;
      readonly held?: true;
    }>;
  }) => {
    const turn = {
      id: "turn",
      status: input.active ? "running" : "completed",
      completedAt: input.active ? null : minutesAgo(input.endedAgo ?? 60),
    };
    registry.set(structure, {
      runs: [
        turn,
        ...input.queued.map(({ ago, held }, index) => ({
          id: `run-${index}`,
          userMessageId: `message-${index}`,
          status: "queued",
          requestedAt: minutesAgo(ago),
          completedAt: null,
          ...(held ? { queueHeld: true } : {}),
        })),
      ],
      messages: input.queued.map(({ by }, index) => ({
        id: `message-${index}`,
        createdBy: by === "user" ? "user" : "agent",
        // No client lists a child result, but it can be stuck all the same.
        ...(by === "child" ? { delegatedCompletion: {} } : {}),
      })),
    } as unknown as ThreadStructure);
    return registry.get(updates);
  };
  const pass = (minutes: number) => {
    now += minutes * 60_000;
    vi.advanceTimersByTime(minutes * 60_000);
    return registry.get(updates);
  };

  expect(show({ queued: [{ by: "child", ago: 1, held: true }] })).toEqual({ kind: "held" });
  expect(
    show({
      queued: [
        { by: "child", ago: 1, held: true },
        { by: "user", ago: 1, held: true },
      ],
    }),
  ).toBeNull();

  // A busy lead may take its time, but not longer than ten minutes.
  expect(
    show({
      active: true,
      queued: [
        { by: "agent", ago: 9 },
        { by: "child", ago: 2 },
      ],
    }),
  ).toBeNull();
  expect(registry.get(atoms.hiddenQueuedAtom(lead))).toBe(1);
  expect(pass(1)).toMatchObject({ kind: "stuck", count: 2, canDeliver: false });
  expect(show({ active: true, queued: [{ by: "user", ago: 30 }] })).toBeNull();

  // An idle lead holds grouped updates back for two minutes, counted from the end of its turn.
  expect(show({ queued: [{ by: "child", ago: 2 }] })).toBeNull();
  expect(pass(1)).toMatchObject({ kind: "stuck", count: 1, canDeliver: true });
  expect(show({ endedAgo: 0, queued: [{ by: "child", ago: 6 }] })).toBeNull();

  expect(show({ queued: [{ by: "agent", ago: 20 }] })).not.toBeNull();
  registry.set(atoms.workShownAtom(lead), true);
  expect(registry.get(updates)).toBeNull();
  registry.set(atoms.workShownAtom(lead), false);
  expect(registry.get(updates)).not.toBeNull();
  expect(show({ queued: [] })).toBeNull();
});

it("names how many updates wait and since when", () => {
  const label = (count: number) =>
    mSource(leadUpdatesLabel({ kind: "stuck", count, since: 0, canDeliver: true }, () => "15:43"));
  expect(label(5)).toBe("5 updates waiting since 15:43");
  expect(label(1)).toBe("1 update waiting since 15:43");
});

it("shows a lead as it was while reports only wait for it", () => {
  const show = (tags: ReadonlyArray<string>, createdBy: "user" | "agent", scheduled = false) => {
    const run = { userMessageId: "asked", requestedAt: v2Now, startedAt: v2Now };
    const projection = {
      ...v2Projection,
      thread: { ...v2Projection.thread, tags },
      runs: [
        { ...run, id: "ended", ordinal: 1, status: "completed", completedAt: v2Now },
        {
          ...run,
          id: "waiting",
          userMessageId: "report",
          ordinal: 2,
          status: "queued",
          startedAt: null,
          completedAt: null,
        },
      ],
      messages: [
        { id: "asked", role: "user", createdBy: "user" },
        {
          id: "report",
          role: "user",
          createdBy,
          ...(scheduled ? { scheduledTaskId: "hourly" } : {}),
        },
      ],
    } as unknown as typeof v2Projection;
    return [deriveThreadRuntime(projection)?.status, deriveLatestThreadRun(projection)?.status];
  };
  expect(show([LEAD_THREAD_TAG], "agent")).toEqual(["completed", "completed"]);
  expect(show([LEAD_THREAD_TAG], "user", true)).toEqual(["completed", "completed"]);
  expect(show([LEAD_THREAD_TAG], "user")).toEqual(["queued", "queued"]);
  expect(show([], "agent")).toEqual(["queued", "queued"]);
});

it("offers every lead action in a row's menu and acts on that thread", async () => {
  const here = EnvironmentId.make("here");
  const thread = (id: string, tags: ReadonlyArray<string>, updatedAt = v2Now) => ({
    ...v2ThreadShell,
    id: ThreadId.make(id),
    title: id,
    tags: [...tags],
    updatedAt,
  });
  const ref = (id: string) => ({ environmentId: here, threadId: ThreadId.make(id) });
  const atoms = leadAtoms({
    here: [
      thread("top", [LEAD_THREAD_TAG]),
      thread("other", [LEAD_THREAD_TAG]),
      thread("moved", [ledByTag("top")]),
      thread("plain", []),
    ],
  });
  const sent: Array<unknown> = [];
  const record =
    (kind: string) =>
    async (_registry: unknown, { threadId }: { threadId: string }, value: unknown) => {
      sent.push([kind, threadId, value]);
    };
  const menu = createLeadThreadMenu({
    leadThreads: {
      actionsAtom: atoms.actionsAtom,
      setLead: record("lead"),
      setStartsFresh: record("fresh"),
      putUnderLead: record("under"),
      setCheckIn: record("check in"),
    },
    creationSource: "web",
    registry: AtomRegistry.make(),
    newId: () => "id",
    onResult: () => {},
  });

  type Item = { id: string; title: string; subactions?: ReadonlyArray<Item> };
  const row: ReadonlyArray<Item> = [
    { id: "settle", title: "Settle" },
    {
      id: "more",
      title: "More",
      subactions: [
        { id: "mark-unread", title: "Mark unread" },
        { id: "organize-menu", title: "Organize", subactions: [] },
      ],
    },
    { id: "delete", title: "Delete" },
  ];
  const entries = menu.entries(ref("moved"), mSource);
  const merged = withLeadRowEntries<Item, Item>(row, entries, "subactions");
  expect(merged.map(({ id }) => id)).toEqual(["settle", "more", "delete"]);
  // More, the entry and the lead: iOS shows no fourth level.
  expect(merged[1]?.subactions?.map(({ title }) => title)).toEqual([
    "Mark unread",
    "Make this a lead thread",
    "Put under a lead",
    "Take out of its lead",
    "Organize",
  ]);
  const under = entries.find(({ id }) => id === "lead:put-under");
  expect(under?.subactions?.map(({ title }) => title)).toEqual(["other"]);

  expect(menu.run(ref("moved"), under!.subactions![0]!.id, mSource)).toBe(true);
  menu.run(ref("moved"), "lead:take-out", mSource);
  menu.run(ref("plain"), "lead:toggle", mSource);
  menu.run(ref("top"), "lead:toggle", mSource);
  menu.run(ref("top"), "lead:check-ins:4h", mSource);
  expect(menu.run(ref("plain"), "archive", mSource)).toBe(false);
  expect(sent).toEqual([
    ["under", "moved", expect.objectContaining({ title: "other" })],
    ["under", "moved", null],
    ["lead", "plain", true],
    ["lead", "top", false],
    ["check in", "top", 4 * 3_600_000],
  ]);
});

it("reads from a lead's own tags whether it starts fresh", () => {
  const environmentId = EnvironmentId.make("here");
  const lead = (id: string, tags: ReadonlyArray<string>) => ({
    ...v2ThreadShell,
    id: ThreadId.make(id),
    tags: [...tags],
  });
  const atoms = leadAtoms({
    here: [
      lead("on", [LEAD_THREAD_TAG, FRESH_START_TAG]),
      lead("off", [LEAD_THREAD_TAG]),
      lead("normal", [FRESH_START_TAG]),
    ],
  });
  const registry = AtomRegistry.make();
  const startsFresh = (id: string) =>
    registry.get(atoms.actionsAtom({ environmentId, threadId: ThreadId.make(id) })).startsFresh;
  expect([startsFresh("on"), startsFresh("off"), startsFresh("normal")]).toEqual([
    true,
    false,
    null,
  ]);
});

it("says while a lead writes its note, starts fresh, and for a while that it did", () => {
  let now = 1_800_000_000_000;
  vi.useFakeTimers({ now });
  onTestFinished(() => void vi.useRealTimers());
  const structure = Atom.make<ThreadStructure | null>(null);
  const lead = { environmentId: EnvironmentId.make("here"), threadId: ThreadId.make("lead") };
  const atoms = leadAtoms(
    { here: [{ ...v2ThreadShell, id: lead.threadId, tags: [LEAD_THREAD_TAG, FRESH_START_TAG] }] },
    structure,
  );
  const registry = AtomRegistry.make();
  const shown = atoms.freshStartAtom(lead);
  onTestFinished(registry.mount(shown));
  const runs = (...rows: ReadonlyArray<readonly [message: string, status: string]>) => {
    registry.set(structure, {
      runs: rows.map(([userMessageId, status]) => ({
        userMessageId,
        status,
        completedAt: status === "completed" ? DateTime.makeUnsafe(now) : null,
      })),
    } as unknown as ThreadStructure);
    return registry.get(shown);
  };
  const pass = (ms: number) => {
    now += ms;
    vi.advanceTimersByTime(ms);
    return registry.get(shown);
  };
  expect(runs(["message", "running"])).toBeNull();
  expect(registry.get(atoms.startsFreshLaterAtom(lead))).toBe(true);
  expect(runs(["lead-note:1:run", "running"])).toEqual({ kind: "writing" });
  expect(registry.get(atoms.startsFreshLaterAtom(lead))).toBe(false);
  expect(runs(["lead-note:1:run", "completed"], ["lead-fresh:note", "running"])).toEqual({
    kind: "starting",
  });
  // The next round follows within seconds, so it is not done yet.
  const at = now;
  expect(runs(["lead-fresh:note", "completed"])).toEqual({ kind: "starting" });
  expect(pass(15_000)).toEqual({ kind: "started", at });
  expect(pass(5 * 60_000)).toBeNull();
});

it("keeps leads and captains mutually exclusive in shared client eligibility", () => {
  const env = EnvironmentId.make("here");
  const leadId = ThreadId.make("lead");
  const captainId = ThreadId.make("captain");
  const claims = new Set<EnvironmentId>([env]);
  const shell = (id: string, over: Partial<OrchestrationV2ThreadShell> = {}) =>
    presentThreadShell(env, {
      ...v2ThreadShell,
      id: ThreadId.make(id),
      title: id,
      ...over,
    });

  const ordinary = shell("ordinary");
  const lead = shell("lead", { tags: [LEAD_THREAD_TAG] });
  const leadWorker = shell("lead-worker", { tags: [ledByTag(leadId)] });
  const captain = shell("captain", { captain: { promotedAt: "2026-12-25T10:00:00.000Z" } });
  const localCaptainWorker = shell("local-captain-worker", {
    lineage: {
      parentThreadId: captainId,
      relationshipToParent: "subagent",
      rootThreadId: captainId,
    },
  });
  const remoteCaptainWorker = shell("remote-captain-worker", {
    delegatedFrom: {
      environmentId: EnvironmentId.make("vps"),
      threadId: ThreadId.make("remote-captain"),
      title: "Remote Captain",
      claimId: "claim-1",
    },
  });

  // Captain eligibility: Labs off vs on, ordinary vs lead/lead-worker, and demotion.
  expect(captainMenuState(ordinary, false)).toBeUndefined();
  expect(captainMenuState(ordinary, true)).toBe(false);
  expect(captainMenuState(captain, false)).toBe(true);
  expect(captainMenuState(lead, true)).toBeUndefined();
  expect(captainMenuState(leadWorker, true)).toBeUndefined();

  // Single, bulk/mixed selection (no partial move), and group move filtering.
  const listedCaptains = [{ environmentId: env, id: captainId, title: "captain" }];
  expect(captainsFor([ordinary], listedCaptains, claims)).toHaveLength(1);
  expect(captainsFor([lead], listedCaptains, claims)).toEqual([]);
  expect(captainsFor([leadWorker], listedCaptains, claims)).toEqual([]);
  expect(captainsFor([ordinary, leadWorker], listedCaptains, claims)).toEqual([]);
  expect(
    groupThreadsFor(
      [ordinary, lead, leadWorker, captain],
      { environmentId: env, id: captainId },
      claims,
    ).map((t) => t.id),
  ).toEqual([ordinary.id]);

  // Lead eligibility: ordinary works; captain and captain-managed workers hide make-lead & put-under-lead.
  const atoms = leadAtoms({
    here: [
      ordinary.source,
      lead.source,
      leadWorker.source,
      captain.source,
      localCaptainWorker.source,
      remoteCaptainWorker.source,
    ],
  });
  const registry = AtomRegistry.make();
  const actionsOf = (t: EnvironmentThreadShell) =>
    registry.get(atoms.actionsAtom({ environmentId: env, threadId: t.id }));

  expect(actionsOf(ordinary).toggle).toBe("make");
  expect(actionsOf(ordinary).leads.map((l) => l.ref.threadId)).toEqual([leadId]);
  expect(actionsOf(lead).toggle).toBe("stop");
  expect(actionsOf(leadWorker).canTakeOut).toBe(true);

  for (const blocked of [captain, localCaptainWorker, remoteCaptainWorker]) {
    expect(actionsOf(blocked).toggle).toBeNull();
    expect(actionsOf(blocked).leads).toEqual([]);
  }
});
