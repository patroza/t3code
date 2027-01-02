/** Fork: gives a thread back the link to its lead where only the lead's tag is left. */
import { CommandId, type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DelegatedFrom,
} from "@t3tools/contracts/orchestrationV2";
import {
  isLeadThread,
  LED_BY_TAG_PREFIX,
  ledByTag,
  unlinkedLedByTagOf,
} from "@t3tools/shared/leadThreads";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { getThreadWithoutLinks } from "./ThreadWithoutLinksFork.ts";

type Row = { readonly thread_id: string };

const isHere = ({
  archivedAt,
  deletedAt,
  handoff,
}: Pick<OrchestrationV2AppThread, "archivedAt" | "deletedAt" | "handoff">) =>
  archivedAt === null && deletedAt === null && handoff == null;

/**
 * A release of January 2027 took the link from threads the user had put under a lead, which put
 * them back in the list. A lead on another machine is only known where that release noted it
 * (`launchedFrom`).
 */
export const repairLeadLinks = Effect.fn("LeadLinkRepair.repair")(function* (here: EnvironmentId) {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const leadOf = Effect.fnUntraced(function* (
    thread: Pick<OrchestrationV2AppThread, "id" | "launchedFrom">,
    tag: string,
  ) {
    const [only, ...others] = yield* sql<Row>`
      SELECT thread_id FROM orchestration_v2_projection_threads
      WHERE substr(thread_id, -48) = ${tag.slice(LED_BY_TAG_PREFIX.length)}`.pipe(
      NodeSqliteClient.readOnly,
    );
    if (only !== undefined) {
      if (others.length > 0) return null;
      const lead = yield* getThreadWithoutLinks(projections, ThreadId.make(only.thread_id));
      return isHere(lead) && isLeadThread(lead)
        ? { environmentId: here, threadId: lead.id, title: lead.title }
        : null;
    }
    const from = thread.launchedFrom;
    return from?.environmentId !== undefined &&
      from.environmentId !== here &&
      ledByTag(from.threadId) === tag
      ? { environmentId: from.environmentId, threadId: from.threadId, title: from.title ?? "" }
      : null;
  });

  const repairOne = Effect.fnUntraced(function* (threadId: ThreadId) {
    const thread = yield* getThreadWithoutLinks(projections, threadId);
    const tag = unlinkedLedByTagOf(thread);
    if (tag === null || thread.deletedAt !== null || thread.handoff != null) return false;
    const leadParent: OrchestrationV2DelegatedFrom | null = yield* leadOf(thread, tag);
    if (leadParent === null) return false;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    yield* engine.dispatch({
      type: "thread.tag.set",
      commandId: CommandId.make(`server:lead-relink:${threadId}:${now}`),
      threadId,
      tag,
      tagged: true,
      leadParent,
      // Changes nothing if the user took the thread out meanwhile.
      leadBefore: tag,
    });
    return true;
  });

  const tagged = yield* sql<Row>`
    SELECT thread_id FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL AND json_valid(payload_json)
      AND payload_json LIKE ${`%"${LED_BY_TAG_PREFIX}%`}
      AND json_type(payload_json, '$.delegatedFrom') IS NOT 'object'`.pipe(
    NodeSqliteClient.readOnly,
  );
  let repaired = 0;
  for (const row of tagged) {
    const threadId = ThreadId.make(row.thread_id);
    const isDone = yield* repairOne(threadId).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("linking a thread to its lead again failed", { threadId, cause }).pipe(
          Effect.as(false),
        ),
      ),
    );
    if (isDone) repaired++;
  }
  if (repaired > 0) yield* Effect.logInfo("Linked threads to their leads again", { repaired });
});
