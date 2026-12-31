/**
 * Fork: the threads of a family on other machines, for an app that is not connected to those. Each
 * machine says only what its own records hold. The one that is asked puts the answers together.
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FamilyMember, FamilyThread } from "@t3tools/contracts/familyLinksFork";
import type { FamilyMoveElsewhere } from "@t3tools/contracts/familyMoveRpc";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import {
  isProviderNativeSubagentThread,
  linkOriginIsFenced,
  OrchestrationV2RemoteTaskChild,
} from "@t3tools/contracts/orchestrationV2";
import { formerLedByTagOf, isLeadThread, ledByTag } from "@t3tools/shared/leadThreads";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { ThreadFamilyTool } from "../../mcp/ThreadFamilyTool.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { isChildOf } from "../../orchestration-v2/FamilyUpdateFork.ts";
import { REMOTE_DELEGATED_TASK_CONDITION } from "../../orchestration-v2/remoteDelegatedTask.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";

const ANSWERS_WITHIN = "5 seconds";
const MAX_DEPTH = 8;
const ASKED_AT_ONCE = 500;

const decodeRemoteChild = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2RemoteTaskChild),
);
const keyOf = ({ environmentId, threadId }: FamilyThread) => `${environmentId}/${threadId}`;

/** The threads right under these, as far as this machine's own records go. */
export const makeUnder = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const here = yield* environment.getEnvironmentId;

  return Effect.fn("FamilyElsewhere.under")(function* (parents: ReadonlyArray<FamilyThread>) {
    if (parents.length === 0) return [];
    const { label: machine } = yield* environment.getDescriptor;
    const byKey = new Map(parents.map((parent) => [keyOf(parent), parent]));
    const byTag = new Map(parents.map((parent) => [ledByTag(parent.threadId), parent]));
    const members: Array<FamilyMember> = [];
    const rows = yield* sql<{
      readonly thread_id: ThreadId;
      readonly parent: string | null;
      readonly from_environment: string | null;
      readonly from_thread: string | null;
      readonly is_tagged: number;
    }>`
      SELECT thread_id,
        CASE WHEN payload_json ->> '$.lineage.relationshipToParent' = 'subagent'
          THEN payload_json ->> '$.lineage.parentThreadId' END AS parent,
        payload_json ->> '$.delegatedFrom.environmentId' AS from_environment,
        payload_json ->> '$.delegatedFrom.threadId' AS from_thread,
        payload_json LIKE '%"fork:led-by:%' OR payload_json LIKE '%"fork:was-led-by:%' AS is_tagged
      FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL AND archived_at IS NULL AND json_valid(payload_json) AND (
        json_type(payload_json, '$.delegatedFrom') = 'object'
        OR payload_json ->> '$.lineage.relationshipToParent' = 'subagent'
        OR payload_json LIKE '%"fork:led-by:%' OR payload_json LIKE '%"fork:was-led-by:%'
      )`.pipe(NodeSqliteClient.readOnly);
    for (const row of rows) {
      const named =
        byKey.get(`${here}/${row.parent}`) ??
        byKey.get(`${row.from_environment}/${row.from_thread}`);
      if (named === undefined && row.is_tagged === 0) continue;
      const shell = yield* threads.getThreadShell(row.thread_id);
      if (shell === null || shell.lineage.workflowStep === true) continue;
      if (isProviderNativeSubagentThread(shell)) continue;
      const { handoff, title } = shell;
      if (handoff?.state === "departed") {
        // The copy it left behind still names its parent, and is all there is of a thread that only
        // had the lead's tag.
        const parent = byTag.get(formerLedByTagOf(shell) ?? "") ?? named;
        if (parent !== undefined && handoff.environmentId !== here)
          members.push({
            environmentId: handoff.environmentId,
            threadId: handoff.threadId,
            parent,
            title,
            machine: handoff.label,
            isLead: isLeadThread(shell),
          });
        continue;
      }
      const parent = named ?? parents.find((one) => isChildOf(shell, one, here));
      if (parent !== undefined && isChildOf(shell, parent, here))
        members.push({
          environmentId: here,
          threadId: shell.id,
          parent,
          title,
          machine,
          isLead: isLeadThread(shell),
        });
    }
    const mine = parents.filter(({ environmentId }) => environmentId === here);
    if (mine.length === 0) return members;
    const tasks = yield* sql<{
      readonly thread_id: ThreadId;
      readonly title: string | null;
      readonly child: string;
    }>`
      SELECT thread_id, payload_json ->> '$.title' AS title,
        json_extract(payload_json, '$.remoteChild') AS child
      FROM orchestration_v2_projection_subagents
      WHERE ${sql.in(
        "thread_id",
        mine.map(({ threadId }) => threadId),
      )} AND ${sql.literal(REMOTE_DELEGATED_TASK_CONDITION)}`.pipe(NodeSqliteClient.readOnly);
    for (const task of tasks) {
      const { environmentId, threadId, label, title } = yield* decodeRemoteChild(task.child);
      if (environmentId === here) continue;
      members.push({
        environmentId,
        threadId,
        parent: byKey.get(`${here}/${task.thread_id}`)!,
        title: task.title ?? title ?? "",
        machine: label,
        isLead: false,
      });
    }
    return members;
  });
});

/** What is under each of these threads on other machines, by the thread here it is under. */
export const makeElsewhere = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const here = yield* environment.getEnvironmentId;
  const under = yield* makeUnder;

  /** Null: that machine did not say, as it is off, older, or lets this one only read. */
  const askPeer = Effect.fn("FamilyElsewhere.askPeer")(
    function* (as: ThreadId, environmentId: EnvironmentId, parents: ReadonlyArray<FamilyThread>) {
      const peer = yield* links.resolve(environmentId);
      if (peer.capabilities.familyLinks !== true) return null;
      const { thread } = yield* threads.getThreadRecords(as, []);
      const scope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId: here,
        requestNamespace: `family:${as}`,
        thread: {
          threadId: as,
          providerSessionId: `family:${as}`,
          providerInstanceId: thread.providerInstanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      };
      const members: Array<FamilyMember> = [];
      for (let start = 0; start < parents.length; start += ASKED_AT_ONCE) {
        const reply = yield* forwarding.call(scope, ThreadFamilyTool, environmentId, {
          change: {
            type: "where",
            threadIds: [],
            under: parents.slice(start, start + ASKED_AT_ONCE),
          },
        });
        if (reply.under === undefined) return null;
        members.push(...reply.under);
      }
      return members;
    },
    Effect.timeout(ANSWERS_WITHIN),
    Effect.orElseSucceed(() => null),
  );

  return Effect.fn("FamilyElsewhere.elsewhere")(function* (
    threadIds: ReadonlyArray<ThreadId>,
    linked: ReadonlyArray<PeerLinkSummary>,
  ) {
    const found = new Map<ThreadId, Array<FamilyMoveElsewhere["threads"][number]>>();
    const unasked = new Map<EnvironmentId, string>();
    const names = new Map(linked.map(({ environmentId, label }) => [environmentId, label]));
    const peers = linked.filter(({ environmentId, status }) => {
      return environmentId !== here && status === "reachable";
    });
    for (const { environmentId, label } of linked)
      if (environmentId !== here && !peers.some((peer) => peer.environmentId === environmentId))
        unasked.set(environmentId, label);
    const reachable = new Set(peers.map(({ environmentId }) => environmentId));
    const isLinked = new Set(
      linked.flatMap(({ environmentId, status, access }) =>
        status === "expired" || access === "read-only" ? [] : [environmentId],
      ),
    );

    interface Asked {
      readonly at: FamilyThread;
      /** The thread here that all this is under. */
      readonly top: ThreadId;
    }
    /** By each place a thread is or was at: a relative can still name the one it left. */
    const known = new Map<string, Asked>();
    let next: Array<FamilyThread> = [];
    /** Threads that came over a limited link. Nothing is asked of other machines for them. */
    const limited = new Set<ThreadId>();
    for (const threadId of threadIds) {
      const at = { environmentId: here, threadId };
      known.set(keyOf(at), { at, top: threadId });
      next.push(at);
      const shell = yield* threads.getThreadShell(threadId);
      if (shell?.linkOrigin !== undefined && linkOriginIsFenced(shell.linkOrigin))
        limited.add(threadId);
      const from = shell?.movedFrom;
      if (from === undefined || known.has(keyOf(from))) continue;
      const before = { environmentId: from.environmentId, threadId: from.threadId };
      known.set(keyOf(before), { at, top: threadId });
      next.push(before);
    }
    const mayAsk = (one: FamilyThread) => !limited.has(known.get(keyOf(one))!.top);
    const as = threadIds.find((threadId) => !limited.has(threadId));
    for (let depth = 0; next.length > 0 && depth < MAX_DEPTH; depth++) {
      const asked = next;
      const askedThere = asked.filter(mayAsk);
      next = [];
      const answers = yield* Effect.forEach(
        as === undefined || askedThere.length === 0
          ? []
          : peers.filter(({ environmentId }) => reachable.has(environmentId)),
        ({ environmentId, label }) =>
          Effect.map(askPeer(as!, environmentId, askedThere), (members) => {
            if (members !== null) return members.map((member) => ({ member, by: environmentId }));
            reachable.delete(environmentId);
            unasked.set(environmentId, label);
            return [];
          }),
        { concurrency: "unbounded" },
      );
      const mine = (yield* under(asked)).map((member) => ({ member, by: here }));
      for (const { member, by } of [...mine, ...answers.flat()]) {
        const { environmentId } = member;
        const parent = known.get(keyOf(member.parent));
        if (parent === undefined || known.has(keyOf(member))) continue;
        // A machine that answered has the last word on its own threads. Another one's record of them
        // can be old: archived there, put under another lead, or moved on.
        const isAsked = reachable.has(environmentId) && !limited.has(parent.top);
        if ((isAsked || environmentId === here) && by !== environmentId) continue;
        const at = { environmentId, threadId: member.threadId };
        known.set(keyOf(at), { at, top: parent.top });
        next.push(at);
        // An app that asks this machine sees its threads itself.
        if (environmentId === here) continue;
        if (!reachable.has(environmentId) && !unasked.has(environmentId))
          unasked.set(environmentId, member.machine);
        const beside = found.get(parent.top) ?? [];
        found.set(parent.top, beside);
        beside.push({
          ...member,
          parent: parent.at,
          machine: names.get(environmentId) ?? member.machine,
          linked: isLinked.has(environmentId),
        });
      }
    }
    return (threadId: ThreadId): FamilyMoveElsewhere => ({
      threads: found.get(threadId) ?? [],
      answered: limited.has(threadId) ? [] : [...reachable],
      unasked: [...new Map([...(limited.has(threadId) ? names : []), ...unasked])].map(
        ([environmentId, machine]) => ({ environmentId, machine }),
      ),
    });
  });
});
