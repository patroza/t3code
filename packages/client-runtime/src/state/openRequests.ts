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
import { isBegunAtom, storedQuestionsAtom } from "./storedQuestions.ts";
import { derivePendingThreadRequests, type PendingThreadRequests } from "./threadRequests.ts";
import type { EnvironmentThreadState } from "./threadState.ts";

type ThreadSync = Pick<EnvironmentThreadState, "status"> &
  Partial<Pick<EnvironmentThreadState, "unconfirmed">>;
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

export interface KnownRequests extends PendingThreadRequests {
  /** More may be open: the thread is behind its row, which leaves out a list too long for it. */
  readonly isIncomplete?: true;
}

interface OpenRequestAtoms {
  /** For the open thread: what its row knows while the thread itself is behind, else null. */
  readonly earlyRequestsAtom: RequestsAtom;
  /** For cards and lists: loads a thread only when its row does not hold its questions. */
  readonly askedRequestsAtom: RequestsAtom;
  /** For the cards of the thread that is open: the same, as far as the thread itself knows better. */
  readonly ownRequestsAtom: RequestsAtom;
  /** Everything still open, also what the user put away: that waits for an answer as before. */
  readonly openRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<KnownRequests | null>;
  /** What the loaded thread asks, without what the user put away. */
  readonly awakeRequestsAtom: RequestsAtom;
  /** What the user put away. Null when that is nothing. */
  readonly snoozedRequestsAtom: RequestsAtom;
  /** Leaves out what a thread's stored copy still asks although it is over. */
  readonly stillAskedAtom: (ref: ScopedThreadRef) => Atom.Atom<StillAsked>;
}
interface StillAsked {
  readonly of: (requests: PendingThreadRequests) => PendingThreadRequests | null;
}
const only = (
  requests: PendingThreadRequests,
  isKept: (request: { readonly requestId: string }) => boolean,
): PendingThreadRequests => {
  const { approvals, userInputs, userCards = [] } = requests;
  return [...approvals, ...userInputs, ...userCards].every(isKept)
    ? requests
    : {
        ...requests,
        approvals: approvals.filter(isKept),
        userInputs: userInputs.filter(isKept),
        userCards: userCards.filter(isKept),
      };
};
const AS_IS: StillAsked = { of: (requests) => requests };

// Beside the details, so that these keep upstream's type.
const openRequestAtoms = new WeakMap<object, OpenRequestAtoms>();
const NOTHING = Atom.make(null);
const UNCHANGED = Atom.make(AS_IS);

export const openRequestsOf = (details: {
  readonly pendingRequestsAtom: RequestsAtom;
}): OpenRequestAtoms =>
  openRequestAtoms.get(details) ?? {
    earlyRequestsAtom: () => NOTHING,
    askedRequestsAtom: details.pendingRequestsAtom,
    ownRequestsAtom: details.pendingRequestsAtom,
    openRequestsAtom: details.pendingRequestsAtom,
    awakeRequestsAtom: details.pendingRequestsAtom,
    snoozedRequestsAtom: () => NOTHING,
    stillAskedAtom: () => UNCHANGED,
  };

export function withOpenRequests<
  Details extends {
    readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
    readonly stateAtom: (ref: ScopedThreadRef) => Atom.Atom<ThreadSync>;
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

  // Awake and put away from one read of the row, so that a snooze never leaves a question out.
  const wholeRowFamily = Atom.family(createRowFamily(everyRequestOf));
  /** What the row lists while it is ahead of the thread. Null while it says nothing newer. */
  const listedFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get): ReadonlyArray<string> | null => {
      const row = get(snapshotAtom(ref.environmentId))?.threads.find(
        (thread) => thread.id === ref.threadId,
      );
      const updatedAt = get(details.updatedAtAtom(ref));
      if (row === undefined || updatedAt === null) return null;
      if (!DateTime.isLessThan(updatedAt, row.updatedAt)) return null;
      const asked = everyRequestOf(row);
      if (asked === null) return [];
      if (asked.open !== undefined) return asked.open.map(({ id }) => id);
      // A long list is left out of the row, which then has only its ids. An older server has none.
      return asked.openIds === undefined ? null : [asked.id, ...asked.openIds];
    }).pipe(
      Atom.withEquality<ReadonlyArray<string> | null>(
        (left, right) => left === right || (left !== null && left.join() === right?.join()),
      ),
    );
  });
  /** A thread that was opened again reads as live before the server has confirmed it. */
  const isLiveFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const { status, unconfirmed } = get(details.stateAtom(parseThreadKey(key)));
      return status === "live" && unconfirmed !== true;
    }),
  );
  /**
   * An answered question must not come back from this device's copy, however long the server is
   * away. Its list confirms what is open, and so does the thread itself when the list is late.
   */
  const stillAskedFamily = Atom.family((key: string) =>
    Atom.make((get): StillAsked => {
      const ref = parseThreadKey(key);
      const { isConfirmed, isAnswering } = get(storedQuestionsAtom(ref.environmentId));
      const isHeard = isConfirmed || (isAnswering && get(isLiveFamily(key)));
      const isBegun = get(isBegunAtom);
      const listed = get(listedFamily(key));
      const ids = listed && new Set(listed);
      const isListed = ({ requestId }: { readonly requestId: string }) =>
        (ids === null || ids.has(requestId)) && (isHeard || isBegun(ref, requestId));
      return { of: (requests) => only(requests, isListed) };
    }),
  );
  const openFamily = Atom.family((key: string) =>
    Atom.make((get): PendingThreadRequests | null => {
      const early = get(earlyFamily(key));
      const loaded = early ?? get(details.pendingRequestsAtom(parseThreadKey(key)));
      const requests = loaded && get(stillAskedFamily(key)).of(loaded);
      const open = requests && openCardRequests(requests, get(cardAnswersAtom));
      return withoutSnoozed(get, key, open, true);
    }),
  );
  const isIncomplete = (get: Atom.AtomContext, ref: ScopedThreadRef): boolean => {
    const row = get(snapshotAtom(ref.environmentId))?.threads.find(({ id }) => id === ref.threadId);
    const asked = row === undefined ? null : everyRequestOf(row);
    if (row === undefined || asked === null || asked.open !== undefined) return false;
    const updatedAt = get(details.updatedAtAtom(ref));
    return updatedAt === null || DateTime.isLessThan(updatedAt, row.updatedAt);
  };
  const allFamily = Atom.family((key: string) =>
    Atom.make((get): KnownRequests | null => {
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
      const open = requests && openCardRequests(requests, get(cardAnswersAtom));
      return open && row === undefined && isIncomplete(get, ref)
        ? { ...open, isIncomplete: true }
        : open;
    }),
  );
  const awakeFamily = Atom.family((key: string) =>
    Atom.make((get) => withoutSnoozed(get, key, get(openFamily(key)), false)),
  );
  /** For lists, which wait for the server's list. `read` can load a thread. */
  const whatMayShow = (
    get: Atom.AtomContext,
    key: string,
    read: () => PendingThreadRequests | null | undefined,
  ): PendingThreadRequests | null =>
    get(storedQuestionsAtom(parseThreadKey(key).environmentId)).isConfirmed
      ? (read() ?? null)
      : null;
  const askedFamily = Atom.family((key: string) =>
    Atom.make((get) =>
      whatMayShow(get, key, () => get(rowFamily(key))?.requests ?? get(awakeFamily(key))),
    ),
  );
  const ownFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const { isConfirmed } = get(storedQuestionsAtom(parseThreadKey(key).environmentId));
      return get((isConfirmed ? askedFamily : awakeFamily)(key));
    }),
  );
  const putAwayFamily = Atom.family((key: string) =>
    Atom.make((get) => whatMayShow(get, key, () => get(snoozedFamily(key))?.requests)),
  );

  const wrapped: Details = {
    ...details,
    pendingRequestsAtom: (ref: ScopedThreadRef) => openFamily(threadKey(ref)),
  };
  openRequestAtoms.set(wrapped, {
    earlyRequestsAtom: (ref) => earlyFamily(threadKey(ref)),
    askedRequestsAtom: (ref) => askedFamily(threadKey(ref)),
    ownRequestsAtom: (ref) => ownFamily(threadKey(ref)),
    openRequestsAtom: (ref) => allFamily(threadKey(ref)),
    awakeRequestsAtom: (ref) => awakeFamily(threadKey(ref)),
    snoozedRequestsAtom: (ref) => putAwayFamily(threadKey(ref)),
    stillAskedAtom: (ref) => stillAskedFamily(threadKey(ref)),
  });
  return wrapped;
}
