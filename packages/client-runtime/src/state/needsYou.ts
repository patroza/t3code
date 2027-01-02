/** Fork: everything that waits for the user, across all leads and connected machines, as one list. */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import { ledByTag, ledByTagOf } from "@t3tools/shared/leadThreads";
import { snoozedTold, snoozedUntil } from "@t3tools/shared/questionSnooze";
import { isUserCardId } from "@t3tools/shared/userCards";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Atom from "effect/reactivity/Atom";
import { type M, msg, type Msg, part, plural } from "gt-i18n";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { type CardAnswer, cardAnswersAtom } from "./cardAnswerState.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import type { LeadAsk } from "./leadAsks.ts";
import { leadAskKind } from "@t3tools/shared/leadAskKind";
import type { LeadNotice } from "./leadNotify.ts";
import type { LeadCard, LeadChoice } from "./leadThreads.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { requestsFromRow } from "./openRequests.ts";
import type { PlaceRequest } from "./questionPlace.ts";
import { snoozedLabel, snoozedRow } from "./questionSnooze.ts";
import { heardPhaseAtom, storedQuestionsAtom } from "./storedQuestions.ts";
import type { EnvironmentThreadState } from "./threadState.ts";
import type { PendingUserInputDraftAnswer } from "./pendingUserInput.ts";
import type {
  PendingThreadRequests,
  ThreadPendingApproval,
  ThreadPendingUserInput,
} from "./threadRequests.ts";

type Ask = Pick<LeadAsk, "environmentId" | "thread" | "kind">;

/** How many entries a thread has in the list, from its row alone. */
function entryCount({ thread, kind }: Ask, isCounted: (requestId: string) => boolean): number {
  const request = thread.pendingRuntimeRequest;
  if (kind === "action" || request === null) return 1;
  const { open, openIds } = request;
  if (open !== undefined) {
    const counted = open.filter(({ id }) => isCounted(id));
    if (counted.length === 0) return 0;
    const { approvals, userInputs, userCards = [] } = requestsFromRow(counted);
    // One without a card still gets a way to its thread.
    return approvals.length + userInputs.length + userCards.length || 1;
  }
  // An older server names only the first when it leaves the list out.
  if (openIds === undefined) return isCounted(request.id) ? 1 : 0;
  return [...new Set([request.id, ...openIds])].filter(isCounted).length;
}

/**
 * How much of a thread waits for the user. Every number adds these up, so that none differs from
 * the list. Only back from a break it is ahead: the last number stays, while the list waits.
 */
export const waitingCount = (get: <A>(atom: Atom.Atom<A>) => A, ask: Ask): number => {
  const { answered } = get(cardAnswersAtom);
  const { isStored, wasKnown, mayShow } = get(storedQuestionsAtom(ask.environmentId));
  // At the start of the app no number was on screen yet, so it waits like the list.
  const waits = isStored && !wasKnown;
  return entryCount(ask, (id) => !answered.has(id) && (!waits || mayShow(id)));
};

interface WaitingAsk {
  readonly ask: Ask;
  /** The nearest lead above it, or the thread itself when that is one. */
  readonly lead: LeadChoice | null;
  /** Every lead above it, by thread key. */
  readonly leads: ReadonlyArray<string>;
  readonly at: number;
}

export interface NeedsYouEntry {
  readonly key: string;
  readonly lead: LeadChoice | null;
  readonly card: LeadCard;
  /** Set when it waits for an approval, which `card` then only names. */
  readonly approval: ThreadPendingApproval | null;
  /** Since when it waits for the user. Null when an older server does not say for an "action". */
  readonly since: string | null;
  /** Until when the user put it away. Null for what waits now. */
  readonly until: string | null;
  /** Whether the thread was told that the user postponed this question. */
  readonly told: boolean;
}

export interface NeedsYou {
  readonly entries: ReadonlyArray<NeedsYouEntry>;
  /** Some of what waits has not loaded yet. */
  readonly loading: boolean;
}

/** Open questions of a thread that the list cannot show, so it says so instead of hiding them. */
export interface UnshownQuestions {
  /** "unloaded": the thread does not load. "no-card": it has, and only it can show them. */
  readonly reason: "unloaded" | "no-card";
  readonly count: number;
}

/** What a card says instead of the questions. */
export const unshownLabel = ({ reason, count }: UnshownQuestions): Msg | string =>
  reason === "unloaded"
    ? msg`${plural({ count }, { one: part`Its question could not be loaded.`, other: part`Its ${{ count }} questions could not be loaded.` })}`
    : msg`${plural({ count }, { one: part`Its question can only be shown in the thread itself.`, other: part`${{ count }} of its questions can only be shown in the thread itself.` })}`;

export type ThreadStateAtom = (
  environmentId: EnvironmentId,
  threadId: ThreadId,
) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentThreadState, unknown>>;

/** How long a question may be on its way before the list says that it does not come. */
const LOADS_WITHIN_MS = 10_000;

const NO_ENTRIES: ReadonlyArray<NeedsYouEntry> = [];

/** How many questions, approvals and other waits are up to the user. */
export const waitingLabel = (count: number): Msg | string => msg`${{ count }} waiting for you`;

/** What the list's button says, from `needsYouButtonAtom` and `onlySnoozedCountAtom`. */
const needsYouLabel = (count: number, onlySnoozed: number): Msg | string =>
  count > 0
    ? waitingLabel(count)
    : onlySnoozed > 0
      ? snoozedLabel(onlySnoozed)
      : msg("Answers waiting to be sent");

/** The same button, which is always there and opens the overview. */
export const overviewLabel = (count: number | null, onlySnoozed: number, resolve: M): string =>
  [msg("Overview"), ...(count === null ? [] : [needsYouLabel(count, onlySnoozed)])]
    .map((text) => resolve(text))
    .join(" · ");

/** The exact time, beside a row that shows only how long ago. */
export const waitingSinceLabel = (time: string): Msg | string => msg`Waiting since ${{ time }}`;

/** Shared by every place that shows a card, so leaving one keeps what was typed there. */
export const cardDraftsAtom = Atom.family((_cardId: string) =>
  Atom.make<Record<string, PendingUserInputDraftAnswer>>({}).pipe(Atom.keepAlive),
);

const askedSince = ({ thread, kind }: Ask): string | null => {
  if (kind !== "action" && thread.pendingRuntimeRequest !== null) {
    return DateTime.formatIso(thread.pendingRuntimeRequest.createdAt);
  }
  const waits = (thread.pendingBackgroundTasks ?? []).find(
    ({ needsUserAction }) => needsUserAction === true,
  );
  return waits?.needsUserActionAt ?? null;
};

/** Its place in the list. Without a time of its own, the thread's last update has to do. */
const askedAt = (ask: Ask): number => {
  const since = askedSince(ask);
  return since === null ? DateTime.toEpochMillis(ask.thread.updatedAt) : Date.parse(since);
};

const parentOf = (
  environmentId: EnvironmentId,
  {
    lineage,
    delegatedFrom,
  }: Pick<OrchestrationV2ThreadShell, "lineage"> &
    Partial<Pick<EnvironmentThreadShell, "delegatedFrom">>,
): ScopedThreadRef | null =>
  lineage.relationshipToParent === "subagent" && lineage.parentThreadId !== null
    ? { environmentId, threadId: lineage.parentThreadId }
    : (delegatedFrom ?? null);

export const sameKeys = (left: ReadonlySet<string>, right: ReadonlySet<string>) =>
  left.size === right.size && [...left].every((key) => right.has(key));

const NOTHING: ReadonlyArray<WaitingAsk> = [];
const NO_ANSWERS: ReadonlyArray<CardAnswer> = [];

export function createNeedsYou(input: {
  readonly serverConfigsAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, Pick<ServerConfig, "environment">>
  >;
  readonly connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
  readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
  readonly threadStateAtom: ThreadStateAtom;
  readonly leadAsksAtom: (lead: ScopedThreadRef) => Atom.Atom<ReadonlyArray<LeadAsk>>;
  readonly snoozedRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
  readonly snoozedLeadAsksAtom: (lead: ScopedThreadRef) => Atom.Atom<ReadonlyArray<LeadAsk>>;
  readonly enabledAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly leadIdsAtom: (environmentId: EnvironmentId) => Atom.Atom<ReadonlySet<ThreadId>>;
  readonly askCard: (
    get: Atom.AtomContext,
    ask: Ask,
    question: ThreadPendingUserInput | null,
    beside: EnvironmentId | null,
  ) => LeadCard;
  readonly isAnswered: (get: Atom.AtomContext, ask: Ask) => boolean;
  /** What the loaded thread says of this request, which its row may not say yet. Null: nothing. */
  readonly requestState: (
    get: Atom.AtomContext,
    ask: Ask,
    requestId: string,
  ) => "pending" | "over" | null;
}) {
  const phaseAtom = heardPhaseAtom(input.connectionPhaseAtom);
  const isReached = (get: Atom.AtomContext, environmentId: EnvironmentId) =>
    get(phaseAtom(environmentId)) === "connected";
  const connected = (get: Atom.AtomContext) =>
    [...get(input.serverConfigsAtom).keys()].filter((id) => isReached(get, id));

  /** Without a lead, an agent may answer first. Its row says when it is up to the user. */
  const isForUser = (get: Atom.AtomContext, { environmentId, thread, kind }: Ask) => {
    const parent = parentOf(environmentId, thread);
    if (parent === null || kind !== "question") return true;
    const request = thread.pendingRuntimeRequest;
    if (request !== null && (request.userOnly === true || isUserCardId(request.id))) return true;
    return get(input.threadShellAtom(parent))?.pendingSubagentRequest === "user_input";
  };

  // From the thread rows alone, so the count costs no request.
  const createAsksAtom = (snoozed: boolean) =>
    Atom.make((get): ReadonlyArray<WaitingAsk> => {
      const environmentIds = connected(get);
      const leadAsksAtom = snoozed ? input.snoozedLeadAsksAtom : input.leadAsksAtom;
      const asks = environmentIds.flatMap((environmentId) =>
        (get(input.snapshotAtom(environmentId))?.threads ?? []).flatMap((row): Array<Ask> => {
          const thread = snoozed ? snoozedRow(row) : row;
          const kind = thread && leadAskKind(thread);
          return thread === null ||
            kind === null ||
            thread.archivedAt !== null ||
            thread.deletedAt !== null
            ? []
            : [{ environmentId, thread, kind }];
        }),
      );
      if (asks.length === 0) return NOTHING;

      const nearest = new Map<string, { readonly lead: LeadChoice; readonly depth: number }>();
      const leads = new Map<string, Array<string>>();
      const addLead = (key: string, lead: LeadChoice) => {
        const above = leads.get(key);
        if (above === undefined) leads.set(key, [threadKey(lead.ref)]);
        else above.push(threadKey(lead.ref));
      };
      for (const environmentId of environmentIds) {
        const leadIds = get(input.leadIdsAtom(environmentId));
        if (leadIds.size === 0) continue;
        for (const { id, title } of get(input.snapshotAtom(environmentId))?.threads ?? []) {
          if (!leadIds.has(id)) continue;
          const lead = { ref: { environmentId, threadId: id }, title };
          nearest.set(threadKey(lead.ref), { lead, depth: 0 });
          for (const ask of get(leadAsksAtom(lead.ref))) {
            const key = threadKey({ environmentId: ask.environmentId, threadId: ask.thread.id });
            addLead(key, lead);
            const current = nearest.get(key);
            if (current === undefined || ask.depth < current.depth) {
              nearest.set(key, { lead, depth: ask.depth });
            }
          }
        }
      }
      return asks
        .flatMap((ask): Array<WaitingAsk> => {
          const { environmentId, thread } = ask;
          const key = threadKey({ environmentId, threadId: thread.id });
          const lead = nearest.get(key)?.lead ?? null;
          // What the user put away was theirs, whoever else could have answered.
          const isTheirs = () => snoozed || isForUser(get, ask);
          if (lead === null && !(get(input.enabledAtom(environmentId)) && isTheirs())) return [];
          const { answered } = get(cardAnswersAtom);
          return entryCount(ask, (id) => !answered.has(id)) === 0
            ? []
            : [{ ask, lead, leads: leads.get(key) ?? [], at: askedAt(ask) }];
        })
        .sort((left, right) => left.at - right.at);
    }).pipe(
      Atom.withEquality<ReadonlyArray<WaitingAsk>>(
        (left, right) =>
          left.length === right.length &&
          left.every(({ ask, lead, leads }, index) => {
            const other = right[index]!;
            return (
              ask.thread === other.ask.thread &&
              lead?.title === other.lead?.title &&
              leads.join() === other.leads.join() &&
              (lead === null ? null : threadKey(lead.ref)) ===
                (other.lead === null ? null : threadKey(other.lead.ref))
            );
          }),
      ),
    );
  const asksAtom = createAsksAtom(false);
  const snoozedAsksAtom = createAsksAtom(true);
  const createCountAtom = (atom: typeof asksAtom) =>
    Atom.make((get) => get(atom).reduce((sum, { ask }) => sum + waitingCount(get, ask), 0));
  const countAtom = createCountAtom(asksAtom);
  const snoozedCountAtom = createCountAtom(snoozedAsksAtom);

  /** The last answers that wait to be sent to a thread or one below it. The list shows them all. */
  const lateAnswersFamily = Atom.family((key: string) =>
    Atom.make((get): ReadonlyArray<CardAnswer> => {
      const { late } = get(cardAnswersAtom);
      const ownTag = ledByTag(parseThreadKey(key).threadId);
      const isBelow = (answer: CardAnswer) => {
        const passed = new Set<string>();
        let at: ScopedThreadRef | null = answer;
        while (at !== null && !passed.has(threadKey(at))) {
          if (threadKey(at) === key) return true;
          passed.add(threadKey(at));
          const { environmentId, threadId }: ScopedThreadRef = at;
          const row = get(input.snapshotAtom(environmentId))?.threads.find(
            ({ id }) => id === threadId,
          );
          // A thread the user put under a lead names it only by its tag.
          if (row !== undefined && ledByTagOf(row) === ownTag) return true;
          const shell: EnvironmentThreadShell | null = get(input.threadShellAtom(at));
          at = shell === null ? null : parentOf(environmentId, shell);
        }
        return false;
      };
      return late.length === 0 ? NO_ANSWERS : late.filter(isBelow).slice(-3);
    }),
  );

  const overdueFamily = Atom.family((_key: string) =>
    Atom.make((get) => {
      // oxlint-disable-next-line effecttsgo/global-timers -- a synchronous Atom refresh must be cancellable
      const timer = setTimeout(() => get.setSelf(true), LOADS_WITHIN_MS);
      get.addFinalizer(() => clearTimeout(timer));
      return false;
    }).pipe(Atom.setIdleTTL(0)),
  );
  /** Read only while a question is missing. A change of the thread that alters nothing stays here. */
  const loadFamily = Atom.family((key: string) => {
    const { environmentId, threadId } = parseThreadKey(key);
    return Atom.make((get): "loading" | "failed" | "behind" | "current" => {
      const result = get(input.threadStateAtom(environmentId, threadId));
      const state = AsyncResult.getOrElse(result, () => null);
      if (state === null) return AsyncResult.isFailure(result) ? "failed" : "loading";
      if (state.status === "deleted") return "failed";
      if (Option.isNone(state.data)) return Option.isSome(state.error) ? "failed" : "loading";
      const row = get(input.snapshotAtom(environmentId))?.threads.find(({ id }) => id === threadId);
      const isCurrent =
        state.status === "live" &&
        state.unconfirmed !== true &&
        row !== undefined &&
        !DateTime.isLessThan(state.data.value.updatedAt, row.updatedAt);
      return isCurrent ? "current" : Option.isSome(state.error) ? "failed" : "behind";
    }).pipe(Atom.setIdleTTL(0));
  });
  const NOTHING_MISSING = { unshown: null, loading: false, waits: false } as const;
  /** What is missing of a thread's questions. Every list asks here, so that none hides one. */
  const missingOf = (
    get: Atom.AtomContext,
    ask: Ask,
    requests: PendingThreadRequests | null,
    snoozed = false,
  ): {
    readonly unshown: UnshownQuestions | null;
    readonly loading: boolean;
    /** Whether the row has something else that never gets a card, like a secret or a link. */
    readonly waits: boolean;
  } => {
    const { answered } = get(cardAnswersAtom);
    const { isStored } = get(storedQuestionsAtom(ask.environmentId));
    const miss = (ids: ReadonlyArray<string>) => {
      if (ids.length === 0) return NOTHING_MISSING;
      if (isStored) return { ...NOTHING_MISSING, loading: true };
      const say = (reason: UnshownQuestions["reason"], count: number) => ({
        ...NOTHING_MISSING,
        unshown: { reason, count },
      });
      // The row of a question that was put away has all there is.
      if (snoozed) return say("no-card", ids.length);
      const key = threadKey({ environmentId: ask.environmentId, threadId: ask.thread.id });
      const load = get(loadFamily(key));
      // A thread loads without what is over, so one it does not list may only be over in the row.
      const listed =
        load === "current"
          ? ids.filter((id) => input.requestState(get, ask, id) === "pending").length
          : 0;
      if (listed === ids.length) return say("no-card", listed);
      // One that is current and does not list it proves that it is over, so only the row is waited for.
      if (load === "failed" || (load !== "current" && get(overdueFamily(key)))) {
        return say("unloaded", ids.length);
      }
      return { ...(listed === 0 ? NOTHING_MISSING : say("no-card", listed)), loading: true };
    };
    const { id, open, openIds, userOnly } = ask.thread.pendingRuntimeRequest ?? {};
    const inRow = openIds ?? open?.map((one) => one.id) ?? [];
    if (requests === null) {
      const ids = new Set<string>(id === undefined ? inRow : [id, ...inRow]);
      return miss([...ids].filter((one) => !answered.has(one)));
    }
    const shown = new Set<string>(
      [...requests.approvals, ...(requests.userCards ?? []), ...requests.userInputs].map(
        ({ requestId }) => requestId,
      ),
    );
    const isMissing = (one: string) =>
      !shown.has(one) && !answered.has(one) && input.requestState(get, ask, one) !== "over";
    // The server has not confirmed all of it.
    if (isStored) return miss(inRow.filter(isMissing));
    // Its thread is still behind the row, or cannot be shown here. A lone one without a card comes
    // with neither list.
    const isPlain = open === undefined && openIds === undefined;
    // A secret or link card is no request of its thread, and an older server sends it as plain.
    const isSecret = userOnly === true && id !== undefined && !isUserCardId(id);
    const isLone = shown.size === 0 && isPlain && ask.kind === "question" && !isSecret;
    const missing = miss((isLone && id !== undefined ? [id] : (openIds ?? [])).filter(isMissing));
    const isUnlisted = id !== undefined && openIds !== undefined && !openIds.includes(id);
    const isSaid = missing.loading || missing.unshown !== null;
    return {
      ...missing,
      // A kind of request without a card, unless the row is only behind.
      waits: (isUnlisted || (shown.size === 0 && !isSaid)) && !input.isAnswered(get, ask),
    };
  };

  const entriesOf = (get: Atom.AtomContext, snoozed: boolean): NeedsYou => {
    const oneMachine = connected(get).length < 2;
    const entries: Array<NeedsYouEntry & { readonly at: number }> = [];
    // Back after an outage, its list is still on the way.
    let loading = [...get(input.serverConfigsAtom).keys()].some(
      (id) => get(input.connectionPhaseAtom(id)) === "connected" && !isReached(get, id),
    );
    for (const { ask, lead, at } of get(snoozed ? snoozedAsksAtom : asksAtom)) {
      const thread = { environmentId: ask.environmentId, threadId: ask.thread.id };
      const key = threadKey(thread);
      const isLead = lead !== null && threadKey(lead.ref) === key;
      const beside = isLead || oneMachine ? ask.environmentId : (lead?.ref.environmentId ?? null);
      const add = (
        question: ThreadPendingUserInput | null,
        approval: ThreadPendingApproval | null,
        unshown?: UnshownQuestions,
      ) => {
        const card = { ...input.askCard(get, ask, question, beside), own: isLead, unshown };
        const request = question ?? approval;
        const until =
          snoozed && request !== null ? snoozedUntil(ask.thread, request.requestId) : null;
        const told = snoozed && request !== null && snoozedTold(ask.thread, request.requestId);
        entries.push({
          key: `${key}:${request?.requestId ?? (unshown ? "unshown" : "wait")}`,
          lead,
          card,
          approval,
          since: request?.createdAt || askedSince(ask),
          until: until === null ? null : DateTime.formatIso(DateTime.makeUnsafe(until)),
          told,
          at: until ?? ((request && Date.parse(request.createdAt)) || at),
        });
      };
      if (ask.kind === "action") {
        add(null, null);
        continue;
      }
      const requests = get(
        snoozed ? input.snoozedRequestsAtom(thread) : input.pendingRequestsAtom(thread),
      );
      const questions = [...(requests?.userCards ?? []), ...(requests?.userInputs ?? [])];
      for (const approval of requests?.approvals ?? []) add(null, approval);
      for (const question of questions) add(question, null);
      const missing = missingOf(get, ask, requests, snoozed);
      if (missing.loading) loading = true;
      if (missing.unshown !== null) add(null, null, missing.unshown);
      if (missing.waits) add(null, null);
    }
    return { entries: entries.sort((left, right) => left.at - right.at), loading };
  };

  return {
    missingOf,
    /** Questions of a machine that cannot be reached are in no number and no list. */
    isReached,
    /** What the user put away, the next to come back first. Lists hold it with their cards. */
    snoozedAtom: Atom.make((get) =>
      get(snoozedCountAtom) === 0 ? NO_ENTRIES : entriesOf(get, true).entries,
    ),
    /** How many questions the user put away. */
    snoozedCountAtom,
    /**
     * Where the one thing a lead waits for came up, or the one that is named. Null when it waits
     * for several and none is named, or when that is over.
     */
    onlyPlaceAtom: (lead: ScopedThreadRef | null, asked: LeadNotice["asked"] = null) =>
      Atom.make((get): Omit<PlaceRequest, "at"> | null => {
        const asks = get(asksAtom).filter((entry) =>
          asked !== null
            ? entry.ask.thread.id === asked.threadId
            : lead !== null && entry.lead !== null && threadKey(entry.lead.ref) === threadKey(lead),
        );
        if (asks.length !== 1) return null;
        const { ask } = asks[0]!;
        const since = askedSince(ask);
        return {
          thread: { environmentId: ask.environmentId, threadId: ask.thread.id },
          requestId:
            ask.kind === "action"
              ? null
              : (asked?.requestId ?? ask.thread.pendingRuntimeRequest?.id ?? null),
          askedAt: since === null ? null : Date.parse(since),
        };
      }),
    /** The threads that wait for the user, by thread key. */
    askingThreadsAtom: Atom.make(
      (get): ReadonlySet<string> =>
        new Set(
          get(asksAtom).map(({ ask }) =>
            threadKey({ environmentId: ask.environmentId, threadId: ask.thread.id }),
          ),
        ),
    ),
    /** The thread rows that stand for something in the list: what asks, and all it works for. */
    askingRowsAtom: Atom.make((get): ReadonlySet<string> => {
      const rows = new Set<string>();
      const asks = get(asksAtom).filter(({ ask }) => waitingCount(get, ask) > 0);
      for (const { ask } of asks) {
        let at: ScopedThreadRef | null = {
          environmentId: ask.environmentId,
          threadId: ask.thread.id,
        };
        while (at !== null && !rows.has(threadKey(at))) {
          rows.add(threadKey(at));
          const shell: EnvironmentThreadShell | null = get(input.threadShellAtom(at));
          at = shell === null ? null : parentOf(at.environmentId, shell);
        }
      }
      for (const { leads } of asks) for (const lead of leads) rows.add(lead);
      return rows;
    }).pipe(Atom.withEquality<ReadonlySet<string>>(sameKeys)),
    /** How much waits for the user: the length of the list, from the thread rows alone. */
    needsYouCountAtom: countAtom,
    /**
     * The count on the list's button, or null without one. It is 0 while only answers wait to be
     * sent, or only questions that were put away are left.
     */
    needsYouButtonAtom: Atom.make((get) => {
      const count = get(countAtom);
      return count === 0 && get(cardAnswersAtom).late.length === 0 && get(snoozedCountAtom) === 0
        ? null
        : count;
    }),
    /** How many questions were put away, while that button is there for nothing else. Otherwise 0. */
    onlySnoozedCountAtom: Atom.make((get) =>
      get(countAtom) === 0 && get(cardAnswersAtom).late.length === 0 ? get(snoozedCountAtom) : 0,
    ),
    lateAnswersAtom: (thread: ScopedThreadRef) => lateAnswersFamily(threadKey(thread)),
    /** Loads the thread of an entry that could not be shown once more. */
    retryUnshown: (registry: AtomRegistry.AtomRegistry, thread: ScopedThreadRef) => {
      registry.refresh(input.threadStateAtom(thread.environmentId, thread.threadId));
      registry.refresh(overdueFamily(threadKey(thread)));
    },
    /** Reads the details of the threads that ask, so only for a list on screen. */
    needsYouAtom: Atom.make((get) => entriesOf(get, false)),
  };
}
