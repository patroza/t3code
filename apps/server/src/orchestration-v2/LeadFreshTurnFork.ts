/** Fork: what T3 Code tells a lead at the start of a fresh context, read the moment it starts. */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import type { ProviderAdapterTurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { isUserCardId } from "@t3tools/shared/userCards";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { renderBrief } from "./LeadBriefFork.ts";
import {
  contextIsStillEmpty,
  FRESH_MESSAGE_PREFIX,
  latestBrief,
  noticesSince,
  saidToUser,
  userStatements,
} from "./LeadBriefStoreFork.ts";
import { isNewHere } from "./MovedLeadFork.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

const MAX_THREADS = 60;
const TALK_ENTRIES = 8;
const MAX_ENTRY_CHARS = 8_000;
const MAX_NOTICE_CHARS = 3_000;

const cut = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max)}\n(cut; read the rest with t3_thread_read)`;

const pullRequestLine = ({ url, snapshot, watch }: ThreadPullRequestLink): string =>
  [
    url,
    snapshot === null ? "state unknown" : snapshot.isDraft ? "draft" : snapshot.state,
    snapshot?.checksState == null ? null : `checks ${snapshot.checksState}`,
    snapshot?.reviewDecision == null ? null : snapshot.reviewDecision,
    watch === undefined ? null : "T3 Code watches it for you",
  ]
    .filter((part) => part !== null)
    .join(", ");

const isOpen = ({ snapshot, watch }: ThreadPullRequestLink): boolean =>
  watch !== undefined || snapshot === null || snapshot.state === "open";

type Store = Pick<
  ProjectionStoreV2Shape,
  "listActiveThreads" | "getThreadShell" | "getThreadRecords" | "getMessagesById" | "getThread"
>;

/** The lead's threads that are not settled, and its open pull requests. */
const currentState = Effect.fn("LeadFreshTurn.currentState")(function* (
  store: Store,
  leadId: ThreadId,
) {
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity);
  const environmentId = Option.isSome(environment)
    ? yield* environment.value.getEnvironmentId
    : null;
  const own = (yield* store.listActiveThreads()).filter(
    (thread) =>
      thread.settledOverride !== "settled" &&
      ((thread.lineage.relationshipToParent === "subagent" &&
        thread.lineage.parentThreadId === leadId) ||
        thread.delegatedFrom?.threadId === leadId),
  );
  const local = yield* Effect.forEach(own.slice(0, MAX_THREADS), ({ id }) =>
    Effect.map(store.getThreadShell(id), (shell) => {
      if (shell === null) return [];
      const waits = shell.pendingRuntimeRequest;
      const state =
        waits !== null
          ? waits.kind === "user_input"
            ? "asks the user a question"
            : "waits for an approval"
          : shell.activeRunId !== null
            ? "working"
            : shell.status === "completed" || shell.status === "idle"
              ? "finished its last turn"
              : shell.status;
      const link =
        environmentId === null
          ? `"${shell.title}" (${id})`
          : formatThreadLink({ environmentId, threadId: id }, shell.title);
      return [
        [
          `- ${link}: ${state}`,
          ...(shell.pullRequests ?? []).filter(isOpen).map((pr) => `  - ${pullRequestLine(pr)}`),
        ].join("\n"),
      ];
    }),
  );
  const { subagents } = yield* store.getThreadRecords(leadId, ["subagents"], {
    subagentStatuses: ["pending", "running", "waiting"],
  });
  const remote = subagents.flatMap(({ remoteChild, title, status }) =>
    remoteChild === undefined
      ? []
      : [
          `- ${formatThreadLink(remoteChild, title ?? remoteChild.title ?? remoteChild.label)} on ${remoteChild.label}: ${status}`,
        ],
  );
  const lead = yield* store.getThread(leadId);
  const threads = [...local.flat(), ...remote];
  const pullRequests = (lead.pullRequests ?? [])
    .filter(isOpen)
    .map((pr) => `- ${pullRequestLine(pr)}`);
  const waiting = yield* store.getThreadRecords(leadId, ["runtimeRequests", "turnItems"], {
    runtimeRequestStatuses: ["pending"],
    turnItemTypes: ["user_input_request"],
    turnItemStatuses: ["waiting"],
  });
  const openCards = new Set(waiting.runtimeRequests.map(({ id }) => id).filter(isUserCardId));
  const cards = waiting.turnItems.flatMap((item) =>
    item.type === "user_input_request" && openCards.has(item.requestId)
      ? [`- ${item.requestId}: ${item.questions.map(({ question }) => question).join(" ")}`]
      : [],
  );
  const shown =
    own.length > MAX_THREADS ? ` (${MAX_THREADS} of ${own.length}, see t3_thread_list)` : "";
  return [
    `Your threads that are not settled${shown}:\n${threads.join("\n") || "(none)"}`,
    `Open pull requests linked to you:\n${pullRequests.join("\n") || "(none)"}`,
    ...(cards.length === 0 ? [] : [`Your open cards for the user:\n${cards.join("\n")}`]),
  ];
});

/** The last words between the user and the lead, and what arrived after the note. */
const recentTalk = Effect.fn("LeadFreshTurn.recentTalk")(function* (
  leadId: ThreadId,
  runId: string,
  since: DateTime.Utc,
) {
  const statements = (yield* userStatements(leadId)).filter(
    (statement) => statement.runId !== runId,
  );
  const recent = statements.filter(
    ({ at }, index) =>
      index >= statements.length - TALK_ENTRIES || DateTime.isGreaterThan(at, since),
  );
  const askedRunIds = recent.flatMap((statement) =>
    statement.runId === null ? [] : [statement.runId],
  );
  const said = [
    ...recent.map(({ at, text }) => ({ at, who: "User", text })),
    ...(yield* saidToUser(leadId, askedRunIds, 40)).map((answer) => ({ ...answer, who: "You" })),
  ].toSorted((a, b) => DateTime.toEpochMillis(a.at) - DateTime.toEpochMillis(b.at));
  const later = said.filter(({ at }) => DateTime.isGreaterThan(at, since)).length;
  const talk = said
    .slice(-Math.max(TALK_ENTRIES, later))
    .map(
      ({ at, who, text }) => `[${DateTime.formatIso(at)}] ${who}: ${cut(text, MAX_ENTRY_CHARS)}`,
    );
  const notices = (yield* noticesSince(leadId, since, runId)).map(
    ({ at, text }) => `[${DateTime.formatIso(at)}] ${cut(text, MAX_NOTICE_CHARS)}`,
  );
  return [
    `The last messages between you and the user, already handled:\n${talk.join("\n\n") || "(none)"}`,
    ...(notices.length === 0
      ? []
      : [
          `What else reached you after you wrote the note, already handled:\n${notices.join("\n\n")}`,
        ]),
  ];
});

/** Text to put before a lead's first turn in a fresh context, or null for any other turn. */
export const freshTurnContext = Effect.fn("LeadFreshTurn.context")(
  function* (
    store: Store,
    input: Pick<ProviderAdapterTurnInput, "threadId" | "runId" | "message">,
    /** Whether this lead may start fresh; otherwise its `/clear` is anyone's `/clear`. */
    allowed: boolean,
  ) {
    const { threadId, runId } = input;
    const carried = input.message.messageId.startsWith(FRESH_MESSAGE_PREFIX);
    const moved = yield* isNewHere(yield* SqlClient.SqlClient, threadId);
    if (!carried && !allowed && !moved) return null;
    const { runs } = yield* store.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
    const fresh = runs[0]?.freshContext === true;
    // The turn meant to bring the brief failed, so this one does.
    if (!fresh && !moved && !(yield* contextIsStillEmpty(threadId, runId))) return null;
    const { messageId } = input.message;
    const message = (yield* store.getMessagesById(threadId, [messageId])).get(messageId);
    // A schedule's fresh session is a side conversation with its own task.
    if (fresh && message?.scheduledTaskId !== undefined) return null;
    const brief = yield* latestBrief(threadId);
    return [
      "<lead_state>",
      `T3 Code read this at ${DateTime.formatIso(yield* DateTime.now)}, when this turn started.`,
      ...(yield* currentState(store, threadId)),
      // Without a brief the user cleared the context on purpose, and nothing is carried over.
      ...(brief === null ? [] : yield* recentTalk(threadId, runId, brief.writtenAt)),
      ...(brief === null || carried
        ? []
        : [`Your last brief. Newer messages win over it.\n${renderBrief(brief)}`]),
      "</lead_state>",
    ].join("\n\n");
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("reading a lead's state for its fresh context failed", { cause }).pipe(
      Effect.as(null),
    ),
  ),
);

/** `freshTurnContext` for a caller whose layer does not name the database it runs on. */
export const makeFreshTurnContext = Effect.gen(function* () {
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity);
  return (...args: Parameters<typeof freshTurnContext>): Effect.Effect<string | null> => {
    if (Option.isNone(sql)) return Effect.succeed(null);
    const context = freshTurnContext(...args).pipe(
      Effect.provideService(SqlClient.SqlClient, sql.value),
    );
    return Option.isNone(environment)
      ? context
      : Effect.provideService(
          context,
          ServerEnvironment.ServerEnvironmentIdentity,
          environment.value,
        );
  };
});
