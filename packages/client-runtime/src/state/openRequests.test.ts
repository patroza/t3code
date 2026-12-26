import { assert, it } from "@effect/vitest";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { ThreadStructure } from "./models.ts";
import { openRequestsOf, requestsFromRow, withOpenRequests } from "./openRequests.ts";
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
      structureValueAtom: () => known as unknown as Atom.Atom<ThreadStructure["runtimeRequests"]>,
    },
    () => snapshot as Atom.Atom<OrchestrationV2ShellSnapshot | null>,
  );
  const registry = AtomRegistry.make();
  const row = (pendingRuntimeRequest: unknown) =>
    registry.set(snapshot, { threads: [{ id: ref.threadId, pendingRuntimeRequest }] });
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
});
