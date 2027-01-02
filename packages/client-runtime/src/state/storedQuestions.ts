/**
 * Fork: whether the questions of a server are only known from this device's stored copy. Some may
 * have been answered elsewhere since, so they wait for the server's word.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { SupervisorConnectionState } from "../connection/model.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { EnvironmentShellStatus } from "./environmentShells.ts";

// Both count from the start or the last return, whatever the connection does meanwhile.
/** A server that cannot be reached must not hide for long what may well be open. */
const CONNECTING_MS = 5_000;
/** A phone may still report the connection it had while it slept. */
const AWAY_MS = 1_000;
/** The same for a list that does not arrive although the server is there. */
const LOADING_MS = 30_000;
/** How long a dropped connection leaves the lists of a machine as they are. */
const SHORT_BREAK_MS = 10_000;

type PhaseAtom = (
  environmentId: EnvironmentId,
) => Atom.Atom<EnvironmentConnectionPhase | undefined>;

interface Connections {
  readonly phaseAtom: PhaseAtom;
  readonly shellStatusAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellStatus>;
  /** Changes each time the app is back on screen, or its machine awake. */
  readonly returnsAtom: Atom.Atom<number>;
  readonly connectionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, unknown>>;
  /** Whether the user has begun to answer this question in its thread's message field. */
  readonly isBegun: (thread: ScopedThreadRef, requestId: string) => boolean;
}

const connectionsAtom = Atom.make<Connections | null>(null).pipe(Atom.keepAlive);
/** The sender of answers sets it. The lists that read it are built before the connections. */
export const storedQuestionsSource = connectionsAtom;

// oxlint-disable-next-line effecttsgo/global-date -- measures a wait on this device
const now = () => Date.now();
const refreshIn = (get: Atom.AtomContext, ms: number) => {
  // oxlint-disable-next-line effecttsgo/global-timers -- a synchronous Atom refresh must be cancellable
  const timer = setTimeout(() => get.refreshSelf(), ms);
  get.addFinalizer(() => clearTimeout(timer));
};

interface StoredQuestions {
  /** True until the server has confirmed what is shown. */
  readonly isStored: boolean;
  /** Whether a question may show. One that did stays until the server has the word on it. */
  readonly mayShow: (requestId: string) => boolean;
  readonly hasShown: () => boolean;
  /** The user has seen this machine's numbers since the app started, so a return keeps them. */
  readonly wasKnown: boolean;
}

/**
 * Counts from the start of the app or its last return. A connection that only drops keeps the
 * questions confirmed, so nothing flickers.
 */
export const storedQuestionsAtom = Atom.family((environmentId: EnvironmentId) => {
  let isConfirmed = false;
  let returns: number | null = null;
  /** The list read live at the return, which a dead connection does as well: the count it had. */
  let liveAtReturn: number | null = null;
  let since: number | null = null;
  /** Shown once, it stays: a connection that comes and goes must not hide it again. */
  let isOverdue = false;
  let wasKnown = false;
  // By question: one that was not on screen yet still waits for the server.
  const answersFor = (ids: Set<string>) => ({
    stored: {
      isStored: true,
      mayShow: (id: string) => ids.has(id),
      hasShown: () => ids.size > 0,
      wasKnown,
    },
    known: {
      isStored: false,
      mayShow: (id: string) => {
        ids.add(id);
        return true;
      },
      hasShown: () => ids.size > 0,
      wasKnown: true,
    },
  });
  let answers = answersFor(new Set());
  const isStoredNow = (get: Atom.AtomContext): boolean => {
    const connections = get(connectionsAtom);
    if (connections === null) return false;
    const phase = get(connections.phaseAtom(environmentId));
    const connected = phase === "connected";
    const isLive = connected && get(connections.shellStatusAtom(environmentId)) === "live";
    const state = AsyncResult.getOrElse(
      get(connections.connectionStateAtom(environmentId)),
      () => null,
    );
    const answered = state?.confirmedResumes ?? 0;
    since ??= now();
    const returned = get(connections.returnsAtom);
    if (returns !== returned) {
      if (returns !== null) {
        isConfirmed = false;
        liveAtReturn = isLive ? answered : null;
        since = now();
        isOverdue = false;
      }
      // At the start too: the lists may have been read before the connections were known.
      answers = answersFor(new Set());
      returns = returned;
    }
    if (!isLive) liveAtReturn = null;
    if (isLive && (liveAtReturn === null || answered > liveAtReturn)) isConfirmed = true;
    if (isConfirmed || isOverdue) {
      wasKnown ||= connected;
      return false;
    }
    const isAway = phase === "offline" || phase === "error" || phase === "unsupported";
    const limit = isAway ? AWAY_MS : connected && !isLive ? LOADING_MS : CONNECTING_MS;
    const left = since + limit - now();
    if (left <= 0) {
      if (!isAway) isOverdue = true;
      return false;
    }
    refreshIn(get, left);
    return true;
  };
  return Atom.make((get): StoredQuestions =>
    isStoredNow(get) ? answers.stored : answers.known,
  ).pipe(Atom.keepAlive);
});

/** Whether a question of a thread stays in its message field although only the stored copy has it. */
export const isBegunAtom = Atom.map(
  connectionsAtom,
  (connections) => connections?.isBegun ?? (() => false),
);

/**
 * The connection as the lists of questions see it: a short break changes nothing in them, nor does
 * one that is found at a return, for as long as the server is waited for.
 *
 * It reads the questions' state each time, so that a machine without any at the return does not
 * start to wait only once one comes.
 */
export const steadyPhaseAtom = (phaseAtom: PhaseAtom): PhaseAtom =>
  Atom.family((environmentId: EnvironmentId) => {
    let connectedUntil: number | null = null;
    let isConnected = false;
    let wasShown = false;
    const steady = (get: Atom.AtomContext): EnvironmentConnectionPhase | undefined => {
      const phase = get(phaseAtom(environmentId));
      const { isStored, wasKnown } = get(storedQuestionsAtom(environmentId));
      const atReturn = () => (isStored && wasKnown ? "connected" : phase);
      if (phase !== "connecting" && phase !== "reconnecting") {
        isConnected = phase === "connected";
        connectedUntil = null;
        // A phone may say so for a moment when it wakes.
        if (phase === "offline") return atReturn();
        // A failure that was there before the return hid the questions already.
        return wasShown && (phase === "error" || phase === "unsupported") ? atReturn() : phase;
      }
      if (isConnected) {
        connectedUntil = now() + SHORT_BREAK_MS;
        isConnected = false;
      }
      const left = (connectedUntil ?? 0) - now();
      if (left <= 0) return atReturn();
      refreshIn(get, left);
      return "connected";
    };
    return Atom.make((get) => {
      const phase = steady(get);
      wasShown = phase === "connected";
      return phase;
    }).pipe(Atom.keepAlive);
  });

/**
 * The same for what may be over by now. Once an outage took a machine's questions off the screen,
 * only its current list brings them back, however long that takes: an answered one never returns.
 */
export const heardPhaseAtom = (phaseAtom: PhaseAtom): PhaseAtom => {
  const steadyAtom = steadyPhaseAtom(phaseAtom);
  return Atom.family((environmentId: EnvironmentId) => {
    let wasConnected = false;
    let isOut = false;
    let returns: number | null = null;
    /** Back in the app, the last number stays. Once it went, it does not return unconfirmed. */
    let mayHold = false;
    return Atom.make((get): EnvironmentConnectionPhase | undefined => {
      const phase = get(steadyAtom(environmentId));
      const connections = get(connectionsAtom);
      if (connections === null) return phase;
      const returned = get(connections.returnsAtom);
      if (returns !== returned) {
        mayHold = returns !== null;
        returns = returned;
      }
      if (phase !== "connected") {
        // The first try of a start is no outage.
        isOut ||= wasConnected || (phase !== undefined && phase !== "connecting");
        mayHold = false;
        return phase;
      }
      wasConnected = true;
      if (!isOut) return phase;
      if (
        get(phaseAtom(environmentId)) === "connected" &&
        get(connections.shellStatusAtom(environmentId)) === "live"
      ) {
        isOut = false;
        return phase;
      }
      const { isStored, wasKnown } = get(storedQuestionsAtom(environmentId));
      return mayHold && isStored && wasKnown ? phase : "connecting";
    }).pipe(Atom.keepAlive);
  });
};
