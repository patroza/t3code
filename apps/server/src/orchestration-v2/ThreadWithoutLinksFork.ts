/**
 * Fork: reads a thread without its linked pull requests. A lead keeps hundreds of finished ones,
 * about 1 MB, and most reads only want its tags, settings or runs.
 * Never for a read whose thread goes back into an event: that would unlink them all.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
  ProjectionRecords,
  ProjectionStoreV2Error,
  ProjectionStoreV2Shape,
} from "./ProjectionStore.ts";

declare const leftOut: unique symbol;

/**
 * The key is optional on a thread, so without it this would still pass for a whole one. No thread
 * accepts this value, so putting the thread into an event is a type error.
 */
export type ThreadWithoutLinks = Omit<OrchestrationV2AppThread, "pullRequests"> & {
  readonly pullRequests?: typeof leftOut;
};

type RecordsWithoutLinks<K extends ProjectionRecordField> = Omit<ProjectionRecords<K>, "thread"> & {
  readonly thread: ThreadWithoutLinks;
};

type Store = Pick<ProjectionStoreV2Shape, "getThreadRecords">;

/** The thread column of `getThreadRecords`. SQLite drops the links before the row leaves its worker. */
export const threadPayload = (sql: SqlClient.SqlClient, filter?: object) =>
  filter !== undefined && "withoutPullRequestLinks" in filter
    ? sql`json_remove(payload_json, '$.pullRequests') AS payload_json`
    : sql`payload_json`;

/** `getThreadRecords` without the links. The filter's own type refuses the option anywhere else. */
export const getRecordsWithoutLinks = <K extends ProjectionRecordField>(
  projections: Store,
  threadId: ThreadId,
  fields: ReadonlyArray<K>,
  filter?: ProjectionRecordFilter,
) =>
  projections.getThreadRecords(threadId, fields, {
    ...filter,
    withoutPullRequestLinks: true as never,
  }) as unknown as Effect.Effect<RecordsWithoutLinks<K>, ProjectionStoreV2Error>;

export const getThreadWithoutLinks = (projections: Store, threadId: ThreadId) =>
  Effect.map(getRecordsWithoutLinks(projections, threadId, []), ({ thread }) => thread);
