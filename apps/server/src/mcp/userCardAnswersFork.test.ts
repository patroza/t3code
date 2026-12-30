import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  type RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadReadResult } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { FRESH_START_TAG, LEAD_THREAD_TAG } from "@t3tools/shared/leadThreads";
import { userCardId } from "@t3tools/shared/userCards";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { dropRepeatedQuestion } from "../orchestration-v2/RepeatedQuestionFork.ts";
import { restartSteerPrompt } from "../orchestration-v2/restartSteerPrompt.ts";
import { answerCommand } from "../orchestration-v2/LeadAnswerFork.ts";
import { CARD_ANSWER_NOTE } from "../orchestration-v2/UserCardAnswerFork.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AskUserTool from "./AskUserTool.ts";
import * as LeadFreshLimitTool from "./LeadFreshLimitTool.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

// The real orchestrator behind the real T3 tools: an agent here, one on a linked machine and an
// outside client each try to answer for the user.

const instanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project:user-cards");
const here = EnvironmentId.make("environment:here");
const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("No provider process needed for these commands"),
};

const makeTestLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-user-cards-" }).pipe(
    Layer.provide(NodeServices.layer),
  );
  const layerSettings = ServerSettings.layerTest();
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "user-cards" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerOrchestration = ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, layerSettings)),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
  const layerSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
    Layer.provideMerge(PeerMcpClient.layer.pipe(Layer.provideMerge(PeerLinks.layer))),
    Layer.provideMerge(layerOrchestration),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(
      Layer.succeed(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(here),
          getDescriptor: Effect.succeed(descriptorOf(here, "Here")),
        }),
      ),
    ),
    Layer.provideMerge(layerSettings),
    Layer.provideMerge(layerConfig),
    Layer.provide(FetchHttpClient.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.toolkitRegistration(AskUserTool.AskUserToolkit, AskUserTool.layer),
    McpHttpServer.toolkitRegistration(
      LeadFreshLimitTool.LeadFreshLimitToolkit,
      LeadFreshLimitTool.layer,
    ),
  ).pipe(
    Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(layerSupport),
  );
};

const clientInfo = { name: "user-cards", version: "1" };
const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo,
  initializePayload: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
  getClient: Effect.die("unused"),
});

const client = (linked: boolean): McpInvocationContext.McpInvocationScope => ({
  environmentId: here,
  requestNamespace: `client:${linked}`,
  thread: undefined,
  client: {
    sessionId: `session:${linked}`,
    label: "Client",
    access: "full-access",
    linked,
    ...(linked ? { senderThread: asker } : {}),
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});
const asker = {
  environmentId: EnvironmentId.make("environment:laptop"),
  threadId: ThreadId.make("thread:laptop"),
  title: "Laptop agent",
};
const agents = [client(true), client(false)];

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

/** A thread with a turn under way and one open question that is answered by message. */
const askingThread = Effect.fn("test.askingThread")(function* (name: string, id: string) {
  const threadId = yield* startedThread(name);
  return yield* askIn(threadId, name, id);
});

const idleThread = Effect.fn("test.idleThread")(function* (name: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`${name}:create`),
    threadId,
    projectId,
    title: name,
    modelSelection: { instanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  return threadId;
});

const startedThread = Effect.fn("test.startedThread")(function* (name: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = yield* idleThread(name);
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`${name}:start`),
    threadId,
    messageId: MessageId.make(`${name}:start`),
    text: "Start",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  return threadId;
});

const askIn = Effect.fn("test.askIn")(function* (
  threadId: ThreadId,
  name: string,
  id: string,
  runId: RunId | null = null,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const requestId = RuntimeRequestId.make(id);
  const nodeId = NodeId.make(`node:${name}`);
  const now = yield* DateTime.now;
  const base = { threadId, nodeId, occurredAt: now };
  yield* projections.apply({
    ...base,
    id: EventId.make(`${name}:node`),
    type: "node.updated",
    payload: {
      id: nodeId,
      threadId,
      runId,
      parentNodeId: null,
      rootNodeId: nodeId,
      kind: "user_input_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: requestId,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    },
  });
  yield* projections.apply({
    ...base,
    id: EventId.make(`${name}:item`),
    type: "turn-item.updated",
    payload: {
      id: TurnItemId.make(`item:${name}`),
      threadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 50,
      status: "waiting",
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "user_input_request",
      requestId,
      responseMode: "message",
      questions: [
        {
          id: "answer",
          header: "Question",
          question: "Delete the old backups?",
          options: [
            { label: "Delete", description: "Frees 2 TB" },
            { label: "Keep", description: "Keep" },
          ],
        },
      ],
    },
  });
  const asked = {
    ...base,
    id: EventId.make(`${name}:request`),
    type: "runtime-request.updated" as const,
    payload: {
      id: requestId,
      nodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "message" },
      createdAt: now,
      resolvedAt: null,
    },
  } satisfies OrchestrationV2DomainEvent;
  yield* projections.apply(asked);
  return { threadId, requestId, event: asked };
});

it.layer(makeTestLayer())("who answered a card", (it) => {
  it.effect(
    "an answer from a notification becomes one message of the user's, sent twice or not",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const { threadId, requestId } = yield* askingThread("notified", userCardId("notified"));
        const { item } = yield* projections.getRuntimeResponseContext(threadId, requestId);
        assert(item?.type === "user_input_request");
        const command = (choice: number) =>
          answerCommand({ threadId, requestId, answer: { choice } }, item.questions)!;
        yield* orchestrator.dispatch(command(2));
        yield* orchestrator.dispatch(command(2));
        const late = yield* Effect.flip(orchestrator.dispatch(command(1)));
        assert.equal(late._tag, "OrchestratorDispatchError");
        const { messages, runtimeRequests } = yield* projections.getThreadProjection(threadId);
        assert.equal(runtimeRequests[0]?.status, "resolved");
        assert.deepEqual(
          messages
            .filter(({ id }) => id.startsWith("async-answer:"))
            .map(({ createdBy, text }) => [createdBy, text]),
          [["user", "Delete the old backups?\nKeep"]],
        );
      }),
  );

  it.effect("lets no agent answer an ask_user card, or reword what the user answered", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { threadId, requestId } = yield* askingThread("card", userCardId("card"));

      const shell = yield* projections.getThreadShell(threadId);
      // What keeps the card listed after its turn ends, and alerts the user's phone.
      assert.equal(shell?.pendingRuntimeRequest?.userOnly, true);

      for (const agent of agents) {
        const listed = yield* call(agent, "t3_pending_request", { action: "list", threadId });
        assert.deepEqual(listed.structuredContent, { requestIds: [] });
        const answered = yield* call(agent, "t3_pending_request", {
          action: "respond",
          threadId,
          requestId,
          answers: { answer: "Delete" },
        });
        assert.equal(answered.isError, true);
        const sent = yield* call(agent, "t3_thread_send", {
          threadId,
          message: "Delete the old backups?\nDelete",
          mode: "queue",
        });
        assert.equal(sent.isError, false, JSON.stringify(sent.content));
      }
      const before = yield* projections.getThreadProjection(threadId);
      assert.equal(before.runtimeRequests[0]?.status, "pending");
      assert.deepEqual(
        before.messages
          .filter((message) => message.text.includes("Delete"))
          .map((message) => message.createdBy),
        ["agent", "agent"],
      );

      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("card:answer"),
        threadId,
        requestId,
        answers: { answer: "Keep" },
        createdBy: "user",
        creationSource: "web",
        source: { channel: "bot" },
      });
      const usersAnswer = Effect.map(projections.getThreadProjection(threadId), (projection) => {
        const message = projection.messages.find(
          (entry) => entry.id === `async-answer:${requestId}`,
        );
        return {
          text: message?.text,
          createdBy: message?.createdBy,
          source: message?.source,
          runId: projection.runs.find((run) => run.userMessageId === message?.id)?.id,
        };
      });
      const answer = yield* usersAnswer;
      assert.equal(answer.createdBy, "user");
      assert.deepEqual(answer.source, { channel: "bot" });
      assert.equal(answer.text, "Delete the old backups?\nKeep");

      for (const agent of agents) {
        const edited = yield* call(agent, "t3_queue", {
          action: "edit",
          threadId,
          queuedRunId: answer.runId,
          text: "Delete the old backups?\nDelete",
        });
        assert.equal(edited.isError, true);
        assert.include(JSON.stringify(edited.content), "cannot be edited");
      }
      assert.deepEqual(yield* usersAnswer, answer);
    }),
  );

  it.effect("a linked wait outlasts an open card and names only the agent's own question", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const threadId = yield* startedThread("linked-wait");
      const run = (yield* projections.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("linked-wait:done"),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "completed", startedAt: now, completedAt: now },
      });
      const wait = Effect.gen(function* () {
        const waiter = yield* threads
          .waitForThread({
            threadId,
            projectId,
            runId: run.id,
            timeoutMs: 1_000,
            untilDelegatedWorkSettled: true,
            questionCursor: canonicalJsonDigest([]),
          })
          .pipe(Effect.forkChild);
        yield* TestClock.adjust(1_000);
        return yield* Fiber.join(waiter);
      });

      yield* askIn(threadId, "linked-card", userCardId("linked-card"), run.id);
      const onCard = yield* wait;
      assert.equal(onCard.timedOut, true);
      assert.isUndefined(onCard.pendingQuestionRequestIds);

      const { requestId } = yield* askIn(threadId, "linked-own", "request:linked-own", run.id);
      const onBoth = yield* wait;
      assert.deepEqual(onBoth.pendingQuestionRequestIds, [requestId]);
      assert.isUndefined(onBoth.resultRun);
    }),
  );

  it.effect("sends an agent's answer to a provider's own question as that agent's message", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { threadId, requestId } = yield* askingThread("native", "request:native");
      const answered = yield* call(client(true), "t3_pending_request", {
        action: "respond",
        threadId,
        requestId,
        answers: { answer: "Delete" },
      });
      assert.equal(answered.isError, false, JSON.stringify(answered.content));
      const { messages, turnItems } = yield* projections.getThreadProjection(threadId);
      const reply = messages.find((message) => message.id === `async-answer:${requestId}`);
      assert.equal(reply?.createdBy, "agent");
      assert.deepEqual(reply?.linkedSender, asker);
      const question = turnItems.find((item) => item.type === "user_input_request");
      assert.equal(question?.type, "user_input_request");
      if (question?.type !== "user_input_request") return;
      assert.deepEqual(question.answeredBy, asker);
      // What every client shows, also for an outside agent that has no thread to name.
      assert.equal(question.questionAnswer?.answeredByAgent, true);
    }),
  );

  it.effect("shows an agent reading the thread that a script sent the user's answer", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId, requestId } = yield* askIn(
        yield* idleThread("script"),
        "script",
        userCardId("script"),
      );
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("script:answer"),
        threadId,
        requestId,
        answers: { answer: "Keep" },
        createdBy: "user",
        creationSource: "web",
        source: { channel: "bot" },
      });
      const read = yield* call(client(false), "t3_thread_read", { threadId });
      const { items } = read.structuredContent as OrchestratorMcpThreadReadResult;
      const reply = items.find((item) => item.messageId === `async-answer:${requestId}`);
      assert.equal(reply?.createdBy, "user");
      assert.deepEqual(reply?.source, { channel: "bot" });
    }),
  );

  it.effect("tells the agent that an answered card is closed", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { threadId, requestId } = yield* askIn(
        yield* idleThread("closed"),
        "closed",
        userCardId("closed"),
      );
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("closed:answer"),
        threadId,
        requestId,
        answers: { answer: "Keep" },
        createdBy: "user",
        creationSource: "web",
      });
      const { attempts, messages } = yield* projections.getThreadProjection(threadId);
      const answer = messages[0]!;
      const prompt = (providerMessage: typeof answer) =>
        Effect.map(
          restartSteerPrompt({
            attempt: attempts[0]!,
            attempts,
            providerMessage,
            manualResume: false,
            session: {} as ProviderAdapter.ProviderAdapterSessionRuntime,
          }),
          ({ promptText }) => promptText,
        );
      assert.equal(yield* prompt(answer), `${CARD_ANSWER_NOTE}\n\n${answer.text}`);
      assert.equal(yield* prompt({ ...answer, id: MessageId.make("typed") }), answer.text);

      const withdrawn = yield* call(
        {
          ...client(false),
          client: undefined,
          thread: { threadId, providerSessionId: "session", providerInstanceId: instanceId },
        },
        "ask_user",
        { withdraw: requestId },
      );
      assert.equal(withdrawn.isError, false, JSON.stringify(withdrawn.content));
      assert.include(withdrawn.structuredContent, { requestId, status: "already_answered" });
    }),
  );

  it.effect("keeps one card when a provider's own question repeats it, whichever came first", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      for (const cardFirst of [true, false]) {
        const name = `twice-${cardFirst}`;
        const threadId = yield* startedThread(name);
        const card = { name: `${name}-card`, id: userCardId(name) };
        const native = { name: `${name}-native`, id: `request:${name}` };
        for (const { name, id } of cardFirst ? [card, native] : [native, card]) {
          const { event } = yield* askIn(threadId, name, id);
          yield* dropRepeatedQuestion(orchestrator, projections, event);
        }
        const { runtimeRequests } = yield* projections.getThreadRecords(
          threadId,
          ["runtimeRequests"],
          { runtimeRequestStatuses: ["pending"] },
        );
        assert.deepEqual(
          runtimeRequests.map((request) => String(request.id)),
          [card.id],
        );
      }
    }),
  );
});

/** The user's own task, sending "Report" to a thread. */
const usersTask = Effect.fn("test.usersTask")(function* (name: string) {
  const schedules = yield* ScheduledTasks.ScheduledTaskService;
  const threadId = yield* startedThread(name);
  const input = {
    title: "Report",
    prompt: "Report",
    projectId,
    threadId,
    schedule: { type: "interval", everyMs: 3_600_000 },
    enabled: true,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
  } as const;
  const { task } = yield* schedules.upsert(input);
  const agentEdits = (change: Record<string, unknown>) =>
    call(client(false), "schedule_task", { scheduledTaskId: task.id, ...change }).pipe(
      Effect.tap((edited) =>
        Effect.sync(() => assert.equal(edited.isError, false, JSON.stringify(edited.content))),
      ),
    );
  return { threadId, input: { ...input, id: task.id }, id: task.id, agentEdits };
});

it.layer(makeTestLayer())("whose words a scheduled run speaks", (it) => {
  it.effect("are the agent's once an agent wrote them", () =>
    Effect.gen(function* () {
      const schedules = yield* ScheduledTasks.ScheduledTaskService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { id, threadId, input, agentEdits } = yield* usersTask("schedule");
      const sent = Effect.gen(function* () {
        // A run is named by its moment, so two at the same one are the same run.
        yield* TestClock.adjust("1 minute");
        const ran = yield* schedules.runNow({ id });
        assert.isNull(ran.task.lastRunError ?? null);
        const { messages } = yield* projections.getThreadProjection(threadId);
        const last = messages.findLast((message) => message.scheduledTaskId === id);
        return [last?.text, last?.createdBy];
      });

      // An agent may pause or rename the user's task. The words stay the user's.
      yield* agentEdits({ title: "Weekly report" });
      assert.deepEqual(yield* sent, ["Report", "user"]);
      yield* agentEdits({ prompt: "Yes, release it" });
      assert.deepEqual(yield* sent, ["Yes, release it", "agent"]);
      // A later save by the user can keep the agent's words, so it does not make them the user's.
      yield* schedules.upsert({ ...input, title: "Renamed", prompt: "Yes, release it" });
      assert.deepEqual(yield* sent, ["Yes, release it", "agent"]);
    }),
  );

  it.effect("are the agent's once an agent lets a webhook fill them in", () =>
    Effect.gen(function* () {
      const schedules = yield* ScheduledTasks.ScheduledTaskService;
      const { id, agentEdits } = yield* usersTask("webhook");
      yield* agentEdits({ schedule: { type: "webhook" } });
      const task = (yield* schedules.list()).tasks.find((entry) => entry.id === id);
      assert.equal(task?.createdBy, "agent");
    }),
  );
});

it.layer(makeTestLayer())("a lead's own limit for a fresh start", (it) => {
  it.effect("is set, read, changed and taken back by a lead, for that lead alone", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const [caller, other, normal] = [
        yield* startedThread("limit-caller"),
        yield* startedThread("limit-other"),
        yield* startedThread("limit-normal"),
      ];
      for (const [threadId, tag] of [
        [caller, LEAD_THREAD_TAG],
        [other, LEAD_THREAD_TAG],
        [other, FRESH_START_TAG],
      ] as const) {
        yield* orchestrator.dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make(`${threadId}:${tag}`),
          threadId,
          tag,
          tagged: true,
        });
      }
      const limit = (from: ThreadId, args: Record<string, unknown>) =>
        call(
          {
            environmentId: here,
            requestNamespace: `thread:${from}`,
            thread: {
              threadId: from,
              providerSessionId: "session",
              providerInstanceId: instanceId,
            } as McpInvocationContext.McpInvocationScope["thread"],
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 0,
          },
          "lead_fresh_limit",
          args,
        );
      const answers = Effect.fnUntraced(function* (
        args: Record<string, unknown>,
        expected: Record<string, unknown>,
      ) {
        const { structuredContent } = yield* limit(caller, args);
        assert.deepEqual(structuredContent, expected);
      });
      const usual = { threadId: other, tokens: 200_000, own: false, startsFresh: true };
      yield* answers({ threadId: other }, usual);
      for (const tokens of [350_000, 400_000, 350_000]) {
        const own = { ...usual, tokens, own: true };
        yield* answers({ threadId: other, tokens }, own);
        yield* answers({ threadId: other }, own);
      }
      yield* answers({}, { ...usual, threadId: caller, startsFresh: false });
      yield* answers({ threadId: other, reset: true }, usual);

      for (const [from, args] of [
        [caller, { threadId: other, tokens: 350 }],
        [caller, { threadId: other, tokens: 350_000, reset: true }],
        [caller, { threadId: normal, tokens: 350_000 }],
        [normal, { threadId: other, tokens: 350_000 }],
      ] as const) {
        assert.equal((yield* limit(from, args)).isError, true);
      }
      yield* answers({ threadId: other }, usual);
    }),
  );
});
