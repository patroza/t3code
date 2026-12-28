/**
 * Fork: a thread's open questions from its list row, for as long as the thread itself does not
 * have them. The row arrives with the thread list, the thread only once it has loaded.
 */
import type { EnvironmentId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2PendingRuntimeRequestSummary,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";

import { cardAnswersAtom, openCardRequests } from "./cardAnswerState.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import type { ThreadStructure } from "./models.ts";
import { everyRequestOf, snoozedRequestOf } from "./questionSnooze.ts";
import { derivePendingThreadRequests, type PendingThreadRequests } from "./threadRequests.ts";

type OpenRequests = NonNullable<OrchestrationV2PendingRuntimeRequestSummary["open"]>;

interface RowRequests {
  readonly id: string;
  readonly createdAt: DateTime.Utc;
  readonly requests: PendingThreadRequests;
}

/** Through upstream's own derivation, so a card is the same before and after the thread loads. */
export const requestsFromRow = (open: OpenRequests): PendingThreadRequests =>
  derivePendingThreadRequests({
    runtimeRequests: open.map((request) => ({
      id: request.id,
      kind: request.kind,
      responseCapability: request.responseCapability,
      status: "pending",
      createdAt: DateTime.makeUnsafe(request.createdAt),
    })) as unknown as OrchestrationV2ThreadProjection["runtimeRequests"],
    turnItems: open.map((request) => ({
      ...request,
      requestId: request.id,
      type: request.kind === "user_input" ? "user_input_request" : "approval_request",
    })) as unknown as OrchestrationV2ThreadProjection["turnItems"],
  });

const selectRequestIds = (structure: ThreadStructure | null) => structure?.runtimeRequests ?? null;

type RequestsAtom = (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;

interface OpenRequestAtoms {
  /** For the open thread: what its row knows while the thread itself is behind, else null. */
  readonly earlyRequestsAtom: RequestsAtom;
  /** For cards and lists: loads a thread only when its row does not hold its questions. */
  readonly askedRequestsAtom: RequestsAtom;
  /** Everything still open, also what the user put away: that waits for an answer as before. */
  readonly openRequestsAtom: RequestsAtom;
  /** What the loaded thread asks, without what the user put away. */
  readonly awakeRequestsAtom: RequestsAtom;
  /** What the user put away. Null when that is nothing. */
  readonly snoozedRequestsAtom: RequestsAtom;
}

// Beside the details, so that these keep upstream's type.
const openRequestAtoms = new WeakMap<object, OpenRequestAtoms>();
const NOTHING = Atom.make(null);

export const openRequestsOf = (details: {
  readonly pendingRequestsAtom: RequestsAtom;
}): OpenRequestAtoms =>
  openRequestAtoms.get(details) ?? {
    earlyRequestsAtom: () => NOTHING,
    askedRequestsAtom: details.pendingRequestsAtom,
    openRequestsAtom: details.pendingRequestsAtom,
    awakeRequestsAtom: details.pendingRequestsAtom,
    snoozedRequestsAtom: () => NOTHING,
  };

export function withOpenRequests<
  Details extends {
    readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
    readonly updatedAtAtom: (ref: ScopedThreadRef) => Atom.Atom<DateTime.Utc | null>;
    readonly structureValueAtom: (
      ref: ScopedThreadRef,
      select: typeof selectRequestIds,
    ) => Atom.Atom<ReturnType<typeof selectRequestIds>>;
  },
>(
  details: Details,
  snapshotAtom: (environmentId: EnvironmentId) => Atom.Atom<OrchestrationV2ShellSnapshot | null>,
): Details {
  const createRowFamily =
    (
      askedOf: (
        thread: OrchestrationV2ThreadShell,
      ) => OrchestrationV2PendingRuntimeRequestSummary | null,
    ) =>
    (key: string) => {
      const ref = parseThreadKey(key);
      let last: { readonly json: string; readonly requests: PendingThreadRequests } | null = null;
      return Atom.make((get): RowRequests | null => {
        const row = get(snapshotAtom(ref.environmentId))?.threads.find(
          (thread) => thread.id === ref.threadId,
        );
        const asked = row === undefined ? null : askedOf(row);
        if (asked?.open === undefined) return null;
        // Each change of a thread replaces its row, mostly with the same questions.
        const json = JSON.stringify(asked.open);
        if (last?.json !== json) last = { json, requests: requestsFromRow(asked.open) };
        return { id: asked.id, createdAt: asked.createdAt, requests: last.requests };
      }).pipe(
        Atom.withEquality<RowRequests | null>(
          (left, right) => left?.requests === right?.requests && left?.id === right?.id,
        ),
      );
    };
  const rowFamily = Atom.family(createRowFamily((thread) => thread.pendingRuntimeRequest));
  const snoozedFamily = Atom.family(createRowFamily(snoozedRequestOf));

  /** `cardsOnly` leaves the thread its own composer: a question that blocks it stays there. */
  const withoutSnoozed = (
    get: Atom.AtomContext,
    key: string,
    requests: PendingThreadRequests | null,
    cardsOnly: boolean,
  ): PendingThreadRequests | null => {
    const snoozed = get(snoozedFamily(key))?.requests;
    if (requests === null || snoozed === undefined) return requests;
    const ids = new Set(
      [...snoozed.approvals, ...snoozed.userInputs, ...(snoozed.userCards ?? [])].map(
        ({ requestId }) => requestId,
      ),
    );
    const isAwake = ({ requestId }: { readonly requestId: RuntimeRequestId }) =>
      !ids.has(requestId);
    return {
      ...requests,
      ...(requests.userCards === undefined
        ? {}
        : { userCards: requests.userCards.filter(isAwake) }),
      ...(cardsOnly
        ? {}
        : {
            approvals: requests.approvals.filter(isAwake),
            userInputs: requests.userInputs.filter(isAwake),
          }),
    };
  };

  const earlyFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get): PendingThreadRequests | null => {
      const row = get(rowFamily(key));
      if (row === null) return null;
      const updatedAt = get(details.updatedAtAtom(ref));
      if (updatedAt === null) return row.requests;
      // The thread has the last word from the moment it knows the request, also once answered.
      const known = get(details.structureValueAtom(ref, selectRequestIds)) ?? [];
      return known.some(({ id }) => id === row.id) || !DateTime.isLessThan(updatedAt, row.createdAt)
        ? null
        : row.requests;
    });
  });

  const openFamily = Atom.family((key: string) =>
    Atom.make((get): PendingThreadRequests | null => {
      const ref = parseThreadKey(key);
      const requests = get(earlyFamily(key)) ?? get(details.pendingRequestsAtom(ref));
      const open =
        requests && openCardRequests(ref, requests, get(cardAnswersAtom), requestsFromRow);
      return withoutSnoozed(get, key, open, true);
    }),
  );
  // Awake and put away from one read of the row, so that a snooze never leaves a question out.
  const wholeRowFamily = Atom.family(createRowFamily(everyRequestOf));
  const allFamily = Atom.family((key: string) =>
    Atom.make((get): PendingThreadRequests | null => {
      const ref = parseThreadKey(key);
      const row = get(wholeRowFamily(key))?.requests;
      const isBehind = () => {
        const updatedAt = get(details.updatedAtAtom(ref));
        if (updatedAt === null) return true;
        const known = get(details.structureValueAtom(ref, selectRequestIds)) ?? [];
        return [
          ...(row?.approvals ?? []),
          ...(row?.userInputs ?? []),
          ...(row?.userCards ?? []),
        ].some(
          ({ requestId, createdAt }) =>
            !known.some(({ id }) => id === requestId) &&
            DateTime.toEpochMillis(updatedAt) < Date.parse(createdAt),
        );
      };
      const requests =
        row !== undefined && isBehind() ? row : get(details.pendingRequestsAtom(ref));
      return requests && openCardRequests(ref, requests, get(cardAnswersAtom), requestsFromRow);
    }),
  );
  const awakeFamily = Atom.family((key: string) =>
    Atom.make((get) => withoutSnoozed(get, key, get(openFamily(key)), false)),
  );
  const askedFamily = Atom.family((key: string) =>
    Atom.make((get) => get(rowFamily(key))?.requests ?? get(awakeFamily(key))),
  );
  const putAwayFamily = Atom.family((key: string) =>
    Atom.make((get) => get(snoozedFamily(key))?.requests ?? null),
  );

  const wrapped: Details = {
    ...details,
    pendingRequestsAtom: (ref: ScopedThreadRef) => openFamily(threadKey(ref)),
  };
  openRequestAtoms.set(wrapped, {
    earlyRequestsAtom: (ref) => earlyFamily(threadKey(ref)),
    askedRequestsAtom: (ref) => askedFamily(threadKey(ref)),
    openRequestsAtom: (ref) => allFamily(threadKey(ref)),
    awakeRequestsAtom: (ref) => awakeFamily(threadKey(ref)),
    snoozedRequestsAtom: (ref) => putAwayFamily(threadKey(ref)),
  });
  return wrapped;
}
