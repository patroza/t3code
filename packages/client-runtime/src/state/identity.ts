/**
 * Per-environment session identity (closed-set claim against the server map).
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type IdentityClaimInput,
  IdentityError,
  type IdentitySnapshot,
  type IdentitySessionClaimResult,
  type SessionIdentityClaim,
  type ThreadParticipantSummary,
} from "@t3tools/contracts/identity";
import { IDENTITY_WS_METHODS } from "@t3tools/contracts/identityRpc";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { request } from "../rpc/client.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

const isIdentityError = Schema.is(IdentityError);

const CLAIM_RETRY_SCHEDULE = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

export function createIdentityEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const snapshot = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "identity-snapshot",
    tag: IDENTITY_WS_METHODS.identityGetSnapshot,
    staleTimeMs: 30_000,
    idleTtlMs: 60_000,
  });

  const sessionClaim = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "identity-session-claim",
    tag: IDENTITY_WS_METHODS.identityGetSessionClaim,
    // The prompt waits for this answer, so one failed read must not leave it unasked.
    execute: (input) =>
      request(IDENTITY_WS_METHODS.identityGetSessionClaim, input).pipe(
        Effect.retry({ schedule: CLAIM_RETRY_SCHEDULE, times: 10, while: isIdentityError }),
      ),
    staleTimeMs: 5_000,
    idleTtlMs: 60_000,
  });

  const claim = createEnvironmentRpcCommand(runtime, {
    label: "identity-claim",
    tag: IDENTITY_WS_METHODS.identityClaim,
  });

  const clearClaim = createEnvironmentRpcCommand(runtime, {
    label: "identity-clear-claim",
    tag: IDENTITY_WS_METHODS.identityClearClaim,
  });

  const clientClaims = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "identity-client-claims",
    tag: IDENTITY_WS_METHODS.identityListClientClaims,
    staleTimeMs: 5_000,
    idleTtlMs: 60_000,
  });

  const setClientClaim = createEnvironmentRpcCommand(runtime, {
    label: "identity-set-client-claim",
    tag: IDENTITY_WS_METHODS.identitySetClientClaim,
  });

  return {
    snapshot,
    sessionClaim,
    claim,
    clearClaim,
    clientClaims,
    setClientClaim,
  };
}

export type IdentityEnvironmentAtoms = ReturnType<typeof createIdentityEnvironmentAtoms>;

/**
 * True only once the server has said that this session has no identity. An answer that is missing,
 * failed, or being asked for again (`waiting`, also after a reconnect) says nothing yet.
 */
export function identityClaimRequired(
  snapshot: AsyncResult.AsyncResult<IdentitySnapshot, unknown>,
  claim: AsyncResult.AsyncResult<IdentitySessionClaimResult, unknown>,
): boolean {
  if (snapshot._tag !== "Success" || snapshot.waiting) return false;
  if (!snapshot.value.enabled || !snapshot.value.claimRequired) return false;
  return claim._tag === "Success" && !claim.waiting && claim.value.claim === null;
}

/** The environments whose server asks this session who it is. */
export function createIdentityClaimRequiredAtom(input: {
  readonly identity: Pick<IdentityEnvironmentAtoms, "snapshot" | "sessionClaim">;
  readonly catalogValueAtom: Atom.Atom<{
    readonly entries: ReadonlyMap<EnvironmentId, unknown>;
  }>;
}): Atom.Atom<ReadonlyArray<EnvironmentId>> {
  return Atom.make((get): ReadonlyArray<EnvironmentId> =>
    [...get(input.catalogValueAtom).entries.keys()].filter((environmentId) => {
      const target = { environmentId, input: {} };
      // Read both, so the claim is not asked for only after the snapshot arrived.
      const snapshot = get(input.identity.snapshot(target));
      const claim = get(input.identity.sessionClaim(target));
      return identityClaimRequired(snapshot, claim);
    }),
  ).pipe(Atom.withEquality<ReadonlyArray<EnvironmentId>>(Equal.equals));
}

/**
 * Who this session is on each environment, for ownership filters, which must key by the thread's
 * environment. `null` is the server's answer "no identity"; an environment that has not answered
 * yet is missing, and a filter must not hide its threads. Asking again keeps the last answer.
 */
export function createIdentityClaimPersonIdByEnvironmentAtom(input: {
  readonly identity: Pick<IdentityEnvironmentAtoms, "sessionClaim">;
  readonly catalogValueAtom: Atom.Atom<{
    readonly entries: ReadonlyMap<EnvironmentId, unknown>;
  }>;
}): Atom.Atom<ReadonlyMap<string, string | null>> {
  return Atom.make((get): ReadonlyMap<string, string | null> => {
    const out = new Map<string, string | null>();
    for (const environmentId of get(input.catalogValueAtom).entries.keys()) {
      const answer = AsyncResult.value(
        get(input.identity.sessionClaim({ environmentId, input: {} })),
      );
      if (Option.isSome(answer)) out.set(environmentId, answer.value.claim?.personId ?? null);
    }
    return out;
  });
}

export function filterPeopleForTypeahead(
  people: IdentitySnapshot["people"],
  query: string,
  minChars: number,
): IdentitySnapshot["people"] {
  const q = query.trim().toLowerCase();
  if (q.length < minChars) return [];
  return people.filter((person) => {
    if (person.username.includes(q)) return true;
    if (person.name?.toLowerCase().includes(q)) return true;
    return false;
  });
}

/** Refine Mine/Theirs by created, participated, or both; `both` is the superset of either role.
 * The relationship applies within the selected mode, including Theirs.
 */
export type OwnershipRelation = "created" | "participated" | "both";

export const DEFAULT_OWNERSHIP_RELATION: OwnershipRelation = "both";

export function isOwnershipRelation(value: unknown): value is OwnershipRelation {
  return value === "created" || value === "participated" || value === "both";
}

/** Mine/both includes started, joined, and unattributed legacy threads; narrower Mine roles exclude unattributed rows.
 * Theirs includes attributed threads without the claim person, refined by the other participants' roles.
 */
export function threadMatchesMine(input: {
  readonly claimPersonId: string | null | undefined;
  readonly originPersonId?: string | null | undefined;
  readonly participantPersonIds?: ReadonlyArray<string> | null | undefined;
  readonly mode: "mine" | "mine-only" | "theirs" | "any";
  /** Defaults to `both` (created or participated). */
  readonly relation?: OwnershipRelation;
}): boolean {
  if (input.mode === "any") return true;

  const relation = input.relation ?? DEFAULT_OWNERSHIP_RELATION;
  const origin = input.originPersonId?.trim().toLowerCase() ?? "";
  const participants = new Set<string>();
  for (const id of input.participantPersonIds ?? []) {
    const personId = id?.trim().toLowerCase() ?? "";
    if (personId.length > 0) participants.add(personId);
  }

  const fullyUnattributed = origin.length === 0 && participants.size === 0;
  // Unattributed stays under Mine only for the default "both" relation.
  if (fullyUnattributed) {
    return input.mode === "mine" && relation === "both";
  }

  const claimId = input.claimPersonId?.trim().toLowerCase() ?? "";
  const fullPeople = new Set<string>(participants);
  if (origin.length > 0) fullPeople.add(origin);

  // No session claim: attributed work is someone else's.
  if (claimId.length === 0) {
    if (input.mode === "mine" || input.mode === "mine-only") return false;
    return matchesTheirsRelation({ relation, origin, participants });
  }

  const createdByMe = origin.length > 0 && origin === claimId;
  // Joined without starting. Origin counts as created, not participated.
  const participatedByMe = !createdByMe && fullPeople.has(claimId);
  const involved = createdByMe || participatedByMe;

  if (input.mode === "mine" || input.mode === "mine-only") {
    if (relation === "created") return createdByMe;
    if (relation === "participated") return participatedByMe;
    return involved;
  }

  // Theirs: not on the thread at all, then refine by others' roles.
  if (involved) return false;
  return matchesTheirsRelation({ relation, origin, participants });
}

function matchesTheirsRelation(input: {
  readonly relation: OwnershipRelation;
  readonly origin: string;
  readonly participants: ReadonlySet<string>;
}): boolean {
  const othersCreated = input.origin.length > 0;
  // Participant list may restate the origin; any non-empty roster is enough
  // for "someone participated" when we already know the claim is not on it.
  const othersParticipated = input.participants.size > 0;
  if (input.relation === "created") return othersCreated;
  if (input.relation === "participated") return othersParticipated;
  return othersCreated || othersParticipated;
}

/** Whether the claimed person participated after someone else started the thread. */
export function isClaimedNonStarterParticipant(input: {
  readonly claimPersonId: string | null | undefined;
  readonly participants: ReadonlyArray<ThreadParticipantSummary>;
}): boolean {
  const claimId = input.claimPersonId?.trim().toLowerCase() ?? "";
  if (claimId.length === 0) return false;
  return input.participants
    .slice(1)
    .some((participant) => participant.personId.trim().toLowerCase() === claimId);
}

/** Look up the claim person for a thread's environment (multi-env clients). */
export function claimPersonIdForEnvironment(
  claimPersonIdByEnvironment: ReadonlyMap<string, string | null | undefined>,
  environmentId: string,
): string | null {
  const value = claimPersonIdByEnvironment.get(environmentId);
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export type { IdentityClaimInput, IdentitySnapshot, SessionIdentityClaim };
