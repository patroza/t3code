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
import * as Atom from "effect/reactivity/Atom";
import { type M, msg, type Msg } from "gt-i18n";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { type CardAnswer, cardAnswersAtom } from "./cardAnswerState.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import type { LeadAsk } from "./leadAsks.ts";
import { leadAskKind } from "@t3tools/shared/leadAskKind";
import type { LeadNotice } from "./leadNotify.ts";
import type { LeadCard, LeadChoice } from "./leadThreads.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import type { PlaceRequest } from "./questionPlace.ts";
import { snoozedCount, snoozedLabel, snoozedRow } from "./questionSnooze.ts";
import { steadyPhaseAtom } from "./storedQuestions.ts";
import type { PendingUserInputDraftAnswer } from "./pendingUserInput.ts";
import type {
  PendingThreadRequests,
  ThreadPendingApproval,
  ThreadPendingUserInput,
} from "./threadRequests.ts";

type Ask = Pick<LeadAsk, "environmentId" | "thread" | "kind">;

interface WaitingAsk {
  readonly ask: Ask;
  /** The nearest lead above it, or the thread itself when that is one. */
  readonly lead: LeadChoice | null;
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

const NO_ENTRIES: ReadonlyArray<NeedsYouEntry> = [];

/** What the list's button says, from `needsYouButtonAtom` and `onlySnoozedCountAtom`. */
const needsYouLabel = (count: number, onlySnoozed: number): Msg | string =>
  count === 0
    ? onlySnoozed > 0
      ? snoozedLabel(onlySnoozed)
      : msg("Answers waiting to be sent")
    : count === 1
      ? msg("1 thread needs you")
      : msg`${{ count }} threads need you`;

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
}) {
  const phaseAtom = steadyPhaseAtom(input.connectionPhaseAtom);
  const connected = (get: Atom.AtomContext) =>
    [...get(input.serverConfigsAtom).keys()].filter(
      (environmentId) => get(phaseAtom(environmentId)) === "connected",
    );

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
      for (const environmentId of environmentIds) {
        const leadIds = get(input.leadIdsAtom(environmentId));
        if (leadIds.size === 0) continue;
        for (const { id, title } of get(input.snapshotAtom(environmentId))?.threads ?? []) {
          if (!leadIds.has(id)) continue;
          const lead = { ref: { environmentId, threadId: id }, title };
          nearest.set(threadKey(lead.ref), { lead, depth: 0 });
          for (const ask of get(leadAsksAtom(lead.ref))) {
            const key = threadKey({ environmentId: ask.environmentId, threadId: ask.thread.id });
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
          const lead = nearest.get(threadKey({ environmentId, threadId: thread.id }))?.lead ?? null;
          // What the user put away was theirs, whoever else could have answered.
          const isTheirs = () => snoozed || isForUser(get, ask);
          if (lead === null && !(get(input.enabledAtom(environmentId)) && isTheirs())) return [];
          return [{ ask, lead, at: askedAt(ask) }];
        })
        .sort((left, right) => left.at - right.at);
    }).pipe(
      Atom.withEquality<ReadonlyArray<WaitingAsk>>(
        (left, right) =>
          left.length === right.length &&
          left.every(({ ask, lead }, index) => {
            const other = right[index]!;
            return (
              ask.thread === other.ask.thread &&
              lead?.title === other.lead?.title &&
              (lead === null ? null : threadKey(lead.ref)) ===
                (other.lead === null ? null : threadKey(other.lead.ref))
            );
          }),
      ),
    );
  const asksAtom = createAsksAtom(false);
  const snoozedAsksAtom = createAsksAtom(true);
  const snoozedCountAtom = Atom.make((get) =>
    get(snoozedAsksAtom).reduce((count, { ask }) => count + snoozedCount(ask.thread), 0),
  );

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

  const entriesOf = (get: Atom.AtomContext, snoozed: boolean): NeedsYou => {
    const oneMachine = connected(get).length < 2;
    const entries: Array<NeedsYouEntry & { readonly at: number }> = [];
    let loading = false;
    for (const { ask, lead, at } of get(snoozed ? snoozedAsksAtom : asksAtom)) {
      const thread = { environmentId: ask.environmentId, threadId: ask.thread.id };
      const key = threadKey(thread);
      const isLead = lead !== null && threadKey(lead.ref) === key;
      const beside = isLead || oneMachine ? ask.environmentId : (lead?.ref.environmentId ?? null);
      const add = (
        question: ThreadPendingUserInput | null,
        approval: ThreadPendingApproval | null,
      ) => {
        const card = { ...input.askCard(get, ask, question, beside), own: isLead };
        const request = question ?? approval;
        const until =
          snoozed && request !== null ? snoozedUntil(ask.thread, request.requestId) : null;
        const told = snoozed && request !== null && snoozedTold(ask.thread, request.requestId);
        entries.push({
          key: `${key}:${request?.requestId ?? "wait"}`,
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
      if (requests === null) {
        loading = true;
        continue;
      }
      const questions = [...(requests.userCards ?? []), ...requests.userInputs];
      for (const approval of requests.approvals) add(null, approval);
      for (const question of questions) add(question, null);
      // A kind of request without a card, unless the row is only behind.
      if (requests.approvals.length + questions.length === 0 && !input.isAnswered(get, ask)) {
        add(null, null);
      }
    }
    return { entries: entries.sort((left, right) => left.at - right.at), loading };
  };

  return {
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
    /** How many threads wait for the user. */
    needsYouCountAtom: Atom.make((get) => get(asksAtom).length),
    /**
     * The count on the list's button, or null without one. It is 0 while only answers wait to be
     * sent, or only questions that were put away are left.
     */
    needsYouButtonAtom: Atom.make((get) => {
      const count = get(asksAtom).length;
      return count === 0 && get(cardAnswersAtom).late.length === 0 && get(snoozedCountAtom) === 0
        ? null
        : count;
    }),
    /** How many questions were put away, while that button is there for nothing else. Otherwise 0. */
    onlySnoozedCountAtom: Atom.make((get) =>
      get(asksAtom).length === 0 && get(cardAnswersAtom).late.length === 0
        ? get(snoozedCountAtom)
        : 0,
    ),
    lateAnswersAtom: (thread: ScopedThreadRef) => lateAnswersFamily(threadKey(thread)),
    /** Reads the details of the threads that ask, so only for a list on screen. */
    needsYouAtom: Atom.make((get) => entriesOf(get, false)),
  };
}
