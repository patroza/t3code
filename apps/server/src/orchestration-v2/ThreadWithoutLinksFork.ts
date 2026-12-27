/**
 * Fork: reads a thread without its linked pull requests. A lead keeps hundreds of finished ones,
 * about 1 MB, and most reads only want its tags, settings or runs.
 * Never for a read whose thread goes back into an event: that would unlink them all.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { ProjectionRecordFilter, ProjectionStoreV2Shape } from "./ProjectionStore.ts";

/** Without the key, so nothing can take a missing list for an empty one. */
export type ThreadWithoutLinks = Omit<OrchestrationV2AppThread, "pullRequests">;

export const withoutLinks = { withoutPullRequestLinks: true } as const;

/** The thread column of `getThreadRecords`. SQLite drops the links before the row leaves its worker. */
export const threadPayload = (sql: SqlClient.SqlClient, filter?: ProjectionRecordFilter) =>
  filter?.withoutPullRequestLinks === true
    ? sql`json_remove(payload_json, '$.pullRequests') AS payload_json`
    : sql`payload_json`;

export const getThreadWithoutLinks = (
  projections: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
  threadId: ThreadId,
) =>
  Effect.map(
    projections.getThreadRecords(threadId, [], withoutLinks),
    ({ thread }): ThreadWithoutLinks => thread,
  );
