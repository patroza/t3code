/**
 * Fork: a finished compaction outlives the idle release of its session. Upstream keeps the agent's
 * process open for up to four hours only because the release drops the copy, although the copy is a
 * file on disk. A provider that can apply it from a new process says so with `keepPreparedCompaction`.
 */
import type { ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

import type { ProviderSessionReleaseReason } from "./ProviderSessionManager.ts";

type Runtime = ProviderAdapter.ProviderAdapterSessionRuntime;
type Owner = Pick<Runtime, "discardPreparedCompaction" | "applyPreparedCompaction">;

const keptOwners = new WeakSet<Owner>();
// The stored session only says "stopped". A changed folder or setting must still drop the copy.
const releasedAsIdle = new Set<ProviderSessionId>();

/** ProviderSessionManager.ts's hook, before a release is stored. */
export const noteRelease = (
  runtime: Pick<Runtime, "providerSessionId" | "keepPreparedCompaction">,
  reason: ProviderSessionReleaseReason,
) =>
  Effect.sync(() => {
    if (reason === "idle_timeout" && runtime.keepPreparedCompaction !== undefined) {
      releasedAsIdle.add(runtime.providerSessionId);
    } else {
      releasedAsIdle.delete(runtime.providerSessionId);
    }
  });

/** Who discards a finished copy: the closed session's runtime would keep all its state in memory. */
export const ownerAfterRelease = (
  owner: Owner & Pick<Runtime, "keepPreparedCompaction">,
  prepared: ProviderAdapter.ProviderAdapterPreparedCompaction,
): Effect.Effect<Owner> =>
  owner.keepPreparedCompaction === undefined
    ? Effect.succeed(owner)
    : owner.keepPreparedCompaction(prepared).pipe(
        Effect.map((kept): Owner => kept ?? { ...owner }),
        Effect.tap((kept) => Effect.sync(() => keptOwners.add(kept))),
      );

/** Whether this event only closed the idle process of a session whose finished copy is kept. */
export const survivesIdleRelease = (entry: object, event: OrchestrationV2DomainEvent): boolean =>
  event.type === "provider-session.updated" &&
  event.payload.status === "stopped" &&
  releasedAsIdle.has(event.payload.id) &&
  "state" in entry &&
  entry.state === "ready" &&
  "owner" in entry &&
  keptOwners.has(entry.owner as Owner);
