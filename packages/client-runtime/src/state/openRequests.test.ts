import { assert, it } from "@effect/vitest";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { vi } from "vite-plus/test";

import { AVAILABLE_CONNECTION_STATE } from "../connection/model.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { EnvironmentShellStatus } from "./environmentShells.ts";
import type { ThreadStructure } from "./models.ts";
import { openRequestsOf, requestsFromRow, withOpenRequests } from "./openRequests.ts";
import { storedQuestionsAtom, storedQuestionsSource } from "./storedQuestions.ts";
import type { PendingThreadRequests } from "./threadRequests.ts";

const ref = { environmentId: EnvironmentId.make("m"), threadId: ThreadId.make("t") };
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 26, 7, minute));
const asks = (id: string, minute: number) => ({
  id: RuntimeRequestId.make(id),
  kind: "user_input" as const,
  createdAt: at(minute),
  open: [
    {
      id: RuntimeRequestId.make(id),
      kind: "user_input" as const,
      createdAt: DateTime.formatIso(at(minute)),
      responseCapability: { type: "message" as const },
      questions: [{ id: "q", header: "Plan", question: `${id}?`, options: [] }],
    },
  ],
});

it("shows a question from the list until the thread knows it", () => {
  const snapshot = Atom.make<unknown>(null).pipe(Atom.keepAlive);
  const loaded = Atom.make<PendingThreadRequests | null>(null).pipe(Atom.keepAlive);
  const updatedAt = Atom.make<DateTime.Utc | null>(null).pipe(Atom.keepAlive);
  const known = Atom.make<ReadonlyArray<{ readonly id: string }>>([]).pipe(Atom.keepAlive);
  let threadReads = 0;
  const details = withOpenRequests(
    {
      pendingRequestsAtom: (_ref: typeof ref) =>
        Atom.make((get) => {
          threadReads += 1;
          return get(loaded);
        }),
      updatedAtAtom: () => updatedAt,
      stateAtom: () => Atom.make({ status: "live" as const }),
      structureValueAtom: () => known as unknown as Atom.Atom<ThreadStructure["runtimeRequests"]>,
    },
    () => snapshot as Atom.Atom<OrchestrationV2ShellSnapshot | null>,
  );
  const registry = AtomRegistry.make();
  const row = (pendingRuntimeRequest: unknown, minute = 10) =>
    registry.set(snapshot, {
      threads: [{ id: ref.threadId, pendingRuntimeRequest, updatedAt: at(minute) }],
    });
  const shown = (atom = details.pendingRequestsAtom(ref)) =>
    registry.get(atom)?.userInputs.map(({ questions }) => questions[0]?.question) ?? null;

  assert.isNull(shown());
  row(asks("new", 10));
  threadReads = 0;
  assert.deepEqual(shown(openRequestsOf(details).askedRequestsAtom(ref)), ["new?"]);
  assert.equal(threadReads, 0, "a card does not load the thread");
  assert.deepEqual(shown(), ["new?"]);

  // A saved copy from before the question.
  registry.set(loaded, { approvals: [], userInputs: [] });
  registry.set(updatedAt, at(5));
  assert.deepEqual(shown(), ["new?"]);

  // The thread knows it and it is answered, although the row still names it.
  registry.set(known, [{ id: "new" }]);
  assert.deepEqual(shown(), []);

  // An older server sends no content.
  row({ id: "later", kind: "user_input", createdAt: at(20) });
  registry.set(loaded, requestsFromRow(asks("later", 20).open));
  assert.deepEqual(shown(openRequestsOf(details).askedRequestsAtom(ref)), ["later?"]);

  // The stored thread still asks what was answered elsewhere, and the list already says so.
  registry.set(updatedAt, at(25));
  assert.deepEqual(shown(), ["later?"]);
  row(null, 30);
  assert.deepEqual(shown(), []);
  row(asks("later", 20), 30);
  assert.deepEqual(shown(), ["later?"]);
});

it("shows nothing from the stored copy until the server was heard, also while it is away", () => {
  vi.useFakeTimers();
  try {
    const phase = Atom.make<EnvironmentConnectionPhase>("connecting").pipe(Atom.keepAlive);
    const status = Atom.make<EnvironmentShellStatus>("cached").pipe(Atom.keepAlive);
    const returns = Atom.make(0).pipe(Atom.keepAlive);
    const resumes = Atom.make(0).pipe(Atom.keepAlive);
    const isAnswered = Atom.make(false).pipe(Atom.keepAlive);
    const unseen = { ...ref, threadId: ThreadId.make("unseen") };
    let begun = false;
    const details = withOpenRequests(
      {
        pendingRequestsAtom: (_ref: typeof ref) => Atom.make(null),
        updatedAtAtom: () => Atom.make(null),
        stateAtom: () => Atom.make({ status: "cached" as const }),
        structureValueAtom: () => Atom.make(null),
      },
      () =>
        Atom.make((get) => ({
          threads: [
            { id: ref.threadId, pendingRuntimeRequest: get(isAnswered) ? null : asks("old", 10) },
            { id: unseen.threadId, pendingRuntimeRequest: asks("unseen", 10) },
          ],
        })) as unknown as Atom.Atom<OrchestrationV2ShellSnapshot>,
    );
    const registry = AtomRegistry.make();
    // The lists may be read before the connections are known, which shows nothing for good.
    registry.mount(openRequestsOf(details).askedRequestsAtom(ref));
    registry.set(storedQuestionsSource, {
      phaseAtom: () => phase,
      shellStatusAtom: () => status,
      returnsAtom: returns,
      connectionStateAtom: () =>
        Atom.make((get) =>
          AsyncResult.success({
            ...AVAILABLE_CONNECTION_STATE,
            confirmedResumes: get(resumes),
          }),
        ),
      isBegun: () => begun,
    });
    const card = openRequestsOf(details).askedRequestsAtom(ref);
    const inThread = details.pendingRequestsAtom(ref);
    registry.mount(card);
    registry.mount(inThread);
    const isShown = () =>
      [card, inThread].map((atom) => (registry.get(atom)?.userInputs.length ?? 0) > 0);
    const both = [true, true];
    const none = [false, false];

    assert.deepEqual(isShown(), none);
    registry.set(phase, "connected");
    assert.deepEqual(isShown(), none);
    registry.set(status, "live");
    assert.deepEqual(isShown(), both);

    // A short drop takes nothing away that the server had confirmed.
    registry.set(status, "cached");
    registry.set(phase, "reconnecting");
    assert.deepEqual(isShown(), both);
    registry.set(phase, "connected");
    assert.deepEqual(isShown(), both);
    registry.set(status, "live");

    // Back from the background the connection looks alive, until it has answered or is replaced.
    registry.set(returns, 1);
    assert.deepEqual(isShown(), none);
    registry.set(resumes, 1);
    assert.deepEqual(isShown(), both);
    registry.set(returns, 2);
    registry.set(status, "cached");
    registry.set(phase, "reconnecting");
    assert.deepEqual(isShown(), none);
    // However long the server is away, what is open may have been answered meanwhile.
    vi.advanceTimersByTime(5_000);
    assert.deepEqual(isShown(), none);
    registry.set(phase, "connected");
    assert.deepEqual(isShown(), none);
    registry.set(status, "live");
    assert.deepEqual(isShown(), both);

    // What the user has begun to answer in the thread stays there with its field.
    begun = true;
    registry.set(returns, 3);
    assert.deepEqual(isShown(), [false, true]);
    registry.set(status, "cached");
    registry.set(phase, "offline");
    vi.advanceTimersByTime(60_000);
    assert.deepEqual(isShown(), [false, true]);

    // A connection that comes and goes does not start the wait again.
    begun = false;
    registry.set(status, "cached");
    registry.set(returns, 4);
    let waited = 0;
    const isWaiting = () => registry.get(storedQuestionsAtom(ref.environmentId)).isStored;
    for (; isWaiting() && waited < 300; waited += 4) {
      registry.set(phase, waited % 8 === 0 ? "connected" : "connecting");
      vi.advanceTimersByTime(4_000);
    }
    assert.isAtMost(waited, 32);
    registry.set(phase, "connected");
    assert.deepEqual(isShown(), none);
    registry.set(status, "live");
    assert.deepEqual(isShown(), both);
    registry.set(status, "cached");

    // Opened without a connection, twice, and then the list loads slowly.
    registry.set(phase, "offline");
    registry.set(returns, 5);
    vi.advanceTimersByTime(1_000);
    assert.deepEqual(isShown(), none);
    registry.set(returns, 6);
    vi.advanceTimersByTime(3_000);
    registry.set(phase, "connecting");
    assert.deepEqual(isShown(), none);
    registry.set(phase, "connected");
    vi.advanceTimersByTime(60_000);
    assert.deepEqual(isShown(), none);
    // One that was never on screen waits for the server as well.
    const other = openRequestsOf(details).askedRequestsAtom(unseen);
    registry.mount(other);
    registry.mount(details.pendingRequestsAtom(unseen));
    const isOtherShown = () =>
      [other, details.pendingRequestsAtom(unseen)].map(
        (atom) => (registry.get(atom)?.userInputs.length ?? 0) > 0,
      );
    assert.deepEqual(isOtherShown(), none);
    assert.isNull(registry.get(other), "an empty one reads as a request without a card");
    // Answered elsewhere, it goes with the list and never returns.
    registry.set(isAnswered, true);
    registry.set(status, "live");
    assert.deepEqual(isShown(), none);
    assert.deepEqual(isOtherShown(), both);
    registry.set(status, "cached");
    for (const next of ["offline", "connecting", "connected"] as const) {
      registry.set(phase, next);
      vi.advanceTimersByTime(6_000);
      assert.deepEqual(isShown(), none);
    }
    // Confirmed and seen before, it still waits after the next return.
    registry.set(isAnswered, false);
    registry.set(returns, 7);
    assert.deepEqual(isShown(), none);

    // A phone that still says offline for a moment on its return shows nothing that may be over.
    registry.set(status, "cached");
    registry.set(phase, "offline");
    registry.set(returns, 8);
    for (const [next, ms] of [
      ["connecting", 100],
      ["connected", 300],
      ["connected", 1_500],
    ] as const) {
      assert.deepEqual(isShown(), none);
      vi.advanceTimersByTime(ms);
      registry.set(phase, next);
    }
    registry.set(isAnswered, true);
    registry.set(status, "live");
    assert.deepEqual(isShown(), none);
  } finally {
    vi.useRealTimers();
  }
});

it("believes the open thread before its list, but only over a connection that answers", () => {
  // The wait is kept for each machine, so this one is not the other test's.
  const ref = { environmentId: EnvironmentId.make("late-list"), threadId: ThreadId.make("t") };
  vi.useFakeTimers();
  try {
    const phase = Atom.make<EnvironmentConnectionPhase>("connected").pipe(Atom.keepAlive);
    const list = Atom.make<EnvironmentShellStatus>("live").pipe(Atom.keepAlive);
    const returns = Atom.make(0).pipe(Atom.keepAlive);
    const resumes = Atom.make(0).pipe(Atom.keepAlive);
    const thread = Atom.make<{ readonly status: "live" | "cached"; readonly unconfirmed?: true }>({
      status: "live",
    }).pipe(Atom.keepAlive);
    const asked = requestsFromRow([...asks("answered", 1).open, ...asks("open", 2).open]);
    const loaded = Atom.make(asked).pipe(Atom.keepAlive);
    const details = withOpenRequests(
      {
        pendingRequestsAtom: (_ref: typeof ref) => loaded,
        stateAtom: () => thread,
        updatedAtAtom: () => Atom.make(at(10)),
        structureValueAtom: () => Atom.make(null),
      },
      // The stored list still has both.
      () =>
        Atom.make({
          threads: [
            {
              id: ref.threadId,
              updatedAt: at(5),
              pendingRuntimeRequest: {
                ...asks("answered", 1),
                open: [...asks("answered", 1).open, ...asks("open", 2).open],
              },
            },
          ],
        } as unknown as OrchestrationV2ShellSnapshot),
    );
    const registry = AtomRegistry.make();
    registry.set(storedQuestionsSource, {
      phaseAtom: () => phase,
      shellStatusAtom: () => list,
      returnsAtom: returns,
      connectionStateAtom: () =>
        Atom.make((get) =>
          AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, confirmedResumes: get(resumes) }),
        ),
      isBegun: () => false,
    });
    const views = [details.pendingRequestsAtom(ref), openRequestsOf(details).ownRequestsAtom(ref)];
    views.forEach((view) => registry.mount(view));
    const shown = () =>
      views.map((view) => registry.get(view)?.userInputs.map(({ requestId }) => String(requestId)));
    const all = (...ids: Array<string>) => [ids, ids];
    assert.deepEqual(shown(), all("answered", "open"));

    // Awake on a dead connection, where thread and list still read live. Then it is replaced.
    registry.set(returns, 1);
    vi.advanceTimersByTime(14_000);
    assert.deepEqual(shown(), all());
    registry.set(phase, "reconnecting");
    registry.set(list, "synchronizing");
    registry.set(thread, { status: "cached" });
    vi.advanceTimersByTime(60_000);
    registry.set(phase, "connected");
    assert.deepEqual(shown(), all());
    registry.set(thread, { status: "live", unconfirmed: true });
    assert.deepEqual(shown(), all());
    registry.set(loaded, requestsFromRow(asks("open", 2).open));
    registry.set(thread, { status: "live" });
    assert.deepEqual(shown(), all("open"));

    // The same connection answers after the next return, and the list is still on its way.
    registry.set(returns, 2);
    assert.deepEqual(shown(), all());
    registry.set(resumes, 1);
    assert.deepEqual(shown(), all("open"));
  } finally {
    vi.useRealTimers();
  }
});

it("does not know whether a question is over while the row leaves its long list out", () => {
  const updatedAt = Atom.make(at(5)).pipe(Atom.keepAlive);
  const { open: _leftOut, ...long } = asks("ninth", 10);
  const details = withOpenRequests(
    {
      pendingRequestsAtom: (_ref: typeof ref) => Atom.make(requestsFromRow([])),
      updatedAtAtom: () => updatedAt,
      stateAtom: () => Atom.make({ status: "live" as const }),
      structureValueAtom: () => Atom.make(null),
    },
    () =>
      Atom.make({
        threads: [{ id: ref.threadId, updatedAt: at(10), pendingRuntimeRequest: long }],
      } as unknown as OrchestrationV2ShellSnapshot),
  );
  const registry = AtomRegistry.make();
  const open = openRequestsOf(details).openRequestsAtom(ref);
  registry.mount(open);
  assert.isTrue(registry.get(open)?.isIncomplete);
  registry.set(updatedAt, at(10));
  assert.isUndefined(registry.get(open)?.isIncomplete);
});

it("drops what is over from a thread that is behind a row with only the ids", () => {
  const { open: _leftOut, ...long } = asks("second", 10);
  const openIds = [long.id];
  const stored = requestsFromRow([...asks("first", 1).open, ...asks("second", 2).open]);
  const details = withOpenRequests(
    {
      pendingRequestsAtom: (_ref: typeof ref) => Atom.make(stored),
      updatedAtAtom: () => Atom.make(at(5)),
      stateAtom: () => Atom.make({ status: "live" as const }),
      structureValueAtom: () => Atom.make(null),
    },
    () =>
      Atom.make({
        threads: [
          { id: ref.threadId, updatedAt: at(10), pendingRuntimeRequest: { ...long, openIds } },
        ],
      } as unknown as OrchestrationV2ShellSnapshot),
  );
  const listed = AtomRegistry.make().get(openRequestsOf(details).askedRequestsAtom(ref));
  assert.deepEqual(
    listed?.userInputs.map(({ requestId }) => String(requestId)),
    ["second"],
  );
});
