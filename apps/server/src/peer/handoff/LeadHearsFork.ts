/**
 * Fork: brings what the user writes to a thread under a lead to that lead, here or on a linked
 * machine. It waits in the table of family links under a state of its own, so a restart or a
 * machine that is off loses nothing.
 */
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FamilyThread, ThreadFamilyResult } from "@t3tools/contracts/familyLinksFork";
import { SaidToThread } from "@t3tools/contracts/leadPlaceFork";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { isLeadThread, LED_BY_TAG_PREFIX, ledByTag, ledByTagOf } from "@t3tools/shared/leadThreads";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { ThreadFamilyTool } from "../../mcp/ThreadFamilyTool.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import { childOf, parentOf } from "../../orchestration-v2/FamilyUpdateFork.ts";
import {
  heardEvent,
  heardItem,
  isUsersOwnWords,
  saidBy,
} from "../../orchestration-v2/LeadHeardFork.ts";
import { placeOf } from "../../orchestration-v2/LeadOldPlaceFork.ts";
import { leadThreadsOn } from "../../orchestration-v2/LeadThreadTurnFork.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../../serverActivation.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import { familyScope } from "./FamilyLinksFork.ts";

const LOOK_EVERY = "10 seconds";
const FIRST_RETRY_MS = 10_000;
const LONGEST_RETRY_MS = 5 * 60_000;
/** After that it is old news to the lead. */
const KEPT_FOR = { days: 7 } as const;
const MAX_STEPS = 16;

const SaidJson = Schema.fromJsonString(SaidToThread);
const encodeSaid = Schema.encodeEffect(SaidJson);
const decodeSaid = Schema.decodeEffect(SaidJson);

interface Row {
  readonly id: string;
  readonly moved_thread_id: ThreadId;
  readonly environment_id: EnvironmentId;
  readonly thread_id: ThreadId;
  readonly change_json: string;
  readonly attempts: number;
}

type Written = Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>;

const answer = (reply: ThreadFamilyResult): ThreadFamilyResult => reply;

export class LeadHears extends Context.Service<
  LeadHears,
  {
    /** Passes on a message of the user's, once its thread has it. Anything else does nothing. */
    readonly note: (item: Written) => Effect.Effect<void>;
    /** From another machine's thread under a lead here. `isLimited`: a link below full access. */
    readonly receive: (
      link: { readonly sessionId: string; readonly isLimited: boolean },
      leadId: ThreadId,
      said: SaidToThread,
    ) => Effect.Effect<ThreadFamilyResult, OrchestratorMcpFailure>;
    /** One try for everything that waits. */
    readonly look: Effect.Effect<void>;
  }
>()("t3/peer/handoff/LeadHearsFork/LeadHears") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sink = yield* EventSink.EventSinkV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const here = yield* environment.getEnvironmentId;
  const oneLook = yield* Semaphore.make(1);
  const oneWrite = yield* Semaphore.make(1);

  const threadOf = Effect.fnUntraced(function* (threadId: ThreadId) {
    if ((yield* threads.getThreadShell(threadId)) === null) return null;
    return (yield* threads.getThreadRecords(threadId, [])).thread;
  });

  /** The thread right above. The tag of a lead under a lead names no machine. */
  const above = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
    const parent = parentOf(thread, here);
    if (parent !== null) return parent;
    const tag = ledByTagOf(thread);
    if (tag === null) return null;
    const lead = placeOf(thread)?.lead;
    if (lead !== undefined && ledByTag(lead.threadId) === tag) return lead;
    const [only, ...others] = yield* sql<{ readonly thread_id: string }>`
      SELECT thread_id FROM orchestration_v2_projection_threads
      WHERE substr(thread_id, -48) = ${tag.slice(LED_BY_TAG_PREFIX.length)}`.pipe(
      NodeSqliteClient.readOnly,
    );
    return only === undefined || others.length > 0
      ? null
      : { environmentId: here, threadId: ThreadId.make(only.thread_id) };
  });

  /** The nearest lead above. Of a parent on another machine, that machine knows if it is one. */
  const leadAbove = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
    let at = thread;
    for (let step = 0; step < MAX_STEPS; step++) {
      const next: FamilyThread | null = yield* above(at);
      if (next === null || next.environmentId !== here) return next;
      const parent: OrchestrationV2AppThread | null = yield* threadOf(next.threadId);
      if (parent === null) return null;
      // A copy a move left behind knows the way on.
      if (isLeadThread(parent) || parent.handoff?.state === "departed") return next;
      at = parent;
    }
    return null;
  });

  const write = Effect.fn("LeadHears.write")(function* (leadId: ThreadId, said: SaidToThread) {
    const lead = yield* threadOf(leadId);
    if (lead === null || lead.deletedAt !== null) return answer({ state: "applied" });
    const { handoff } = lead;
    if (handoff?.state === "departing") return answer({ state: "moving" });
    if (handoff?.state === "departed") {
      const { environmentId, threadId, label } = handoff;
      const to = { environmentId, threadId, label, title: lead.title };
      return answer({ state: "moving", moved: [{ threadId: leadId, to }] });
    }
    if (lead.archivedAt !== null || !isLeadThread(lead) || !leadThreadsOn())
      return answer({ state: "applied" });
    const now = yield* DateTime.now;
    const item = heardItem(leadId, said, now);
    yield* oneWrite.withPermit(
      Effect.gen(function* () {
        // Its message can be reported again, by then maybe already told.
        const known = yield* sql`
          SELECT 1 FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${item.id}`;
        if (known.length === 0) yield* sink.write({ events: [heardEvent(item, now)] });
      }),
    );
    return answer({ state: "applied" });
  });

  const tellPeer = Effect.fnUntraced(function* (row: Row, said: SaidToThread) {
    const thread = yield* threadOf(row.moved_thread_id);
    if (thread === null) return answer({ state: "applied" });
    return yield* forwarding
      .call(familyScope(here, thread), ThreadFamilyTool, row.environment_id, {
        threadId: row.thread_id,
        change: { type: "said", said },
      })
      .pipe(
        // An older machine or one that is off may take it later. A link that may not never will.
        Effect.catch((failure) =>
          Effect.succeed(
            answer({ state: failure.code === "capability_denied" ? "refused" : "moving" }),
          ),
        ),
      );
  });

  const drop = (row: Row) => sql`DELETE FROM t3_fork_family_updates WHERE id = ${row.id}`;

  const send = Effect.fn("LeadHears.send")(function* (row: Row) {
    const said = yield* decodeSaid(row.change_json);
    const now = yield* DateTime.now;
    if (DateTime.isLessThan(DateTime.makeUnsafe(said.at), DateTime.subtract(now, KEPT_FOR)))
      return yield* drop(row);
    const reply =
      row.environment_id === here ? yield* write(row.thread_id, said) : yield* tellPeer(row, said);
    if (reply.state === "applied" || reply.state === "refused") return yield* drop(row);
    const to = reply.moved?.[0]?.to;
    if (to !== undefined)
      return yield* sql`
        UPDATE t3_fork_family_updates
        SET environment_id = ${to.environmentId}, thread_id = ${to.threadId}, attempts = 0,
          next_at = ''
        WHERE id = ${row.id}`;
    const delay = Math.min(FIRST_RETRY_MS * 2 ** Math.min(row.attempts, 10), LONGEST_RETRY_MS);
    return yield* sql`
      UPDATE t3_fork_family_updates SET attempts = ${row.attempts + 1},
        next_at = ${DateTime.formatIso(DateTime.add(now, { milliseconds: delay }))}
      WHERE id = ${row.id}`;
  });

  const look = oneLook
    .withPermit(
      Effect.gen(function* () {
        const rows = yield* sql<Row>`
          SELECT * FROM t3_fork_family_updates
          WHERE state = 'said' AND next_at <= ${DateTime.formatIso(yield* DateTime.now)}
          ORDER BY rowid`;
        for (const row of rows)
          yield* send(row).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("lead-hears.send-failed", { id: row.id, cause }),
            ),
          );
      }),
    )
    .pipe(Effect.ignoreCause({ log: true }));

  const note: LeadHears["Service"]["note"] = Effect.fn("LeadHears.note")(
    function* (item) {
      if (!leadThreadsOn() || item.createdBy !== "user" || item.runId === null) return;
      const thread = yield* threadOf(item.threadId);
      if (thread === null) return;
      const lead = yield* leadAbove(thread);
      if (lead === null) return;
      const { runs } = yield* threads.getThreadRecords(item.threadId, ["runs"], {
        runIds: [item.runId],
      });
      const { messageId } = item;
      const message = (yield* threads.getMessagesById(item.threadId, [messageId])).get(messageId);
      if (!isUsersOwnWords(item, runs[0], message?.source)) return;
      const said = saidBy(item, { environmentId: here, threadId: thread.id, title: thread.title });
      yield* sql`
        INSERT INTO t3_fork_family_updates
          (id, moved_thread_id, environment_id, thread_id, change_json, state, next_at)
        VALUES (${`said:${item.messageId}`}, ${thread.id}, ${lead.environmentId},
          ${lead.threadId}, ${yield* encodeSaid(said)}, 'said', '')
        ON CONFLICT (id) DO NOTHING`;
      // Another machine can be slow to answer, and the next message must not wait for that.
      if (lead.environmentId === here) yield* look;
    },
    (effect, { threadId }) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("telling a lead what the user wrote failed", { threadId, cause }),
        ),
      ),
  );

  const receive: LeadHears["Service"]["receive"] = Effect.fn("LeadHears.receive")(
    function* ({ sessionId, isLimited }, leadId, said) {
      const lead = yield* threadOf(leadId);
      // A limited link may speak only to leads it brought, or for threads the lead started there.
      if (lead !== null && isLimited && lead.linkOrigin?.sessionId !== sessionId) {
        const { subagents } = yield* threads.getThreadRecords(leadId, ["subagents"]);
        const isIts = subagents.some((task) => {
          const child = childOf(task, here);
          return child?.environmentId === said.environmentId && child.threadId === said.threadId;
        });
        if (!isIts) return answer({ state: "refused" });
      }
      return yield* write(leadId, said);
    },
    Effect.catch((cause) =>
      Effect.logWarning("lead-hears.receive-failed", { cause }).pipe(
        Effect.andThen(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "The lead could not be told yet.",
          }),
        ),
      ),
    ),
  );

  yield* forkParked(
    Stream.runForEach(threads.streamReactorEvents("withTurnItems"), (event) =>
      event.type === "turn-item.updated" && event.payload.type === "user_message"
        ? note(event.payload)
        : Effect.void,
    ).pipe(Effect.ignoreCause({ log: true })),
  );
  yield* forkParked(look.pipe(Effect.andThen(Effect.sleep(LOOK_EVERY)), Effect.forever));

  return LeadHears.of({ note, receive, look });
});

export const layer = Layer.effect(LeadHears, make);
