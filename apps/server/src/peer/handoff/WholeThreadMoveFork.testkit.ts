/** Fork: two real servers, linked, that move a whole thread between them. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  type RuntimeRequestId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ThreadImportPartInput } from "@t3tools/contracts/threadMoveFork";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../../testkit/CapturingCodexAdapter.ts";
import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import { PhoneUse } from "../../background/phoneUseFork.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerHttp from "../../http.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as ThreadImportPartTool from "../../mcp/ThreadImportPartTool.ts";
import * as AgentPullRequestEnds from "../../orchestration-v2/AgentPullRequestEnds.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import { renderBrief, type StoredBrief } from "../../orchestration-v2/LeadBriefFork.ts";
import { FRESH_MESSAGE_PREFIX } from "../../orchestration-v2/LeadBriefStoreFork.ts";
import * as LeadPushFork from "../../orchestration-v2/LeadPushFork.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as PullRequestWatchReactor from "../../orchestration-v2/PullRequestWatchReactor.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "../PeerLinks.testkit.ts";
import * as PeerMcpClient from "../PeerMcpClient.ts";
import * as FamilyLinks from "./FamilyLinksFork.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import * as ThreadArrivalLayer from "./threadArrivalLayerFork.ts";
import * as ThreadArrival from "./ThreadArrivalFork.ts";
import * as ThreadDeparture from "./ThreadDepartureFork.ts";
import * as ThreadHandoff from "./ThreadHandoff.ts";

export const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
export const laptop = descriptorOf("environment-laptop", "Laptop");
export const box = descriptorOf("environment-box", "Box", { wholeThreadImport: true });
/** A version of the box from before whole threads could move. */
export const descriptorWithoutWholeImport = descriptorOf("environment-box", "Box");
export const laptopProject = ProjectId.make("project:laptop");
export const boxProject = ProjectId.make("project:box");

export const layerTestHost = Layer.mergeAll(NodeHttpServer.layerTest, VcsProcess.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

export const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.flatMap(VcsProcess.VcsProcess, (processes) =>
    processes.run({
      operation: "WholeThreadMove.test",
      command: "git",
      cwd,
      args,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    }),
  ).pipe(Effect.orDie);

export const makeRepos = Effect.gen(function* () {
  const files = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* files.makeTempDirectoryScoped({ prefix: "t3-whole-move-" });
  const laptopRepo = path.join(root, "laptop");
  const boxRepo = path.join(root, "box");
  yield* files.makeDirectory(laptopRepo);
  yield* git(laptopRepo, ["init", "--quiet", "--initial-branch=main"]);
  yield* files.writeFileString(path.join(laptopRepo, ".gitignore"), ".env\n");
  yield* files.writeFileString(path.join(laptopRepo, ".env"), "SECRET=1\n");
  yield* git(laptopRepo, ["add", ".gitignore"]);
  yield* git(laptopRepo, ["commit", "--quiet", "-m", "start"]);
  yield* git(root, ["clone", "--quiet", laptopRepo, boxRepo]);
  return { root, laptopRepo, boxRepo };
});

export const seedProject = (id: ProjectId, workspaceRoot: string) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const at = "2026-10-01T00:00:00.000Z";
      yield* (yield* ProjectStore.ProjectStoreV2).apply({
        sequence: 1,
        eventId: EventId.make(`seed-project:${id}`),
        aggregateKind: "project",
        aggregateId: id,
        occurredAt: at,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId: id,
          title: "app",
          workspaceRoot,
          defaultModelSelection: null,
          scripts: [],
          createdAt: at,
          updatedAt: at,
        },
      });
    }),
  ).pipe(Layer.provide(ProjectStore.layer));

export const layerOrchestration = (
  name: string,
  workspace: string,
  turns: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  holdTurn?: Effect.Effect<void>,
) => {
  const database = SqlitePersistence.layerMemory;
  const stores = Layer.mergeAll(
    database,
    EventStore.layer.pipe(Layer.provideMerge(database)),
    ProjectionStore.layer.pipe(Layer.provideMerge(database)),
  );
  return ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(database))),
    Layer.provideMerge(
      Layer.merge(
        ProviderReplayHarness.layerWithRegistry(
          {
            name,
            runtimePolicyOverride: {
              cwd: workspace,
              approvalPolicy: "never",
              sandboxPolicy: {
                type: "readOnly",
                access: { type: "fullAccess" },
                networkAccess: false,
              },
            },
          },
          ProviderAdapterRegistry.layerSingle(
            makeCapturingCodexAdapter(turns, {
              response: `${name} replied.`,
              modelSelection,
              ...(holdTurn === undefined ? {} : { holdTurn }),
            }),
          ),
          { databaseLayer: database },
        ),
        ServerSettings.layerTest(),
      ),
    ),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(stores))),
    Layer.provideMerge(stores),
  );
};

/** The box knows one agent, with an ordinary option and one that sets the agent's own mode. */
const codexProvider = {
  instanceId: modelSelection.instanceId,
  models: [
    {
      slug: modelSelection.model,
      capabilities: {
        optionDescriptors: [
          { id: "effort", label: "Effort", type: "select", options: [] },
          { id: "agent-mode", label: "Mode", type: "select", options: [], role: "mode" },
        ],
      },
    },
  ],
} as unknown as ServerProvider;
export const layerProviders = Layer.succeed(ProviderRegistry.ProviderRegistry, {
  getProviders: Effect.succeed([codexProvider]),
  refreshWorkspaceSnapshot: () => Effect.succeed([codexProvider]),
} as unknown as ProviderRegistry.ProviderRegistry["Service"]);

export const serviceOf = (descriptor: typeof laptop) =>
  Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(descriptor.environmentId),
    getDescriptor: Effect.succeed(descriptor),
  });

/** What becomes of a part, or of the import after them. An effect runs there before it arrives. */
export type Fate =
  | "arrives"
  | "lost"
  | "reply lost"
  | "never answered"
  | "arrives unanswered"
  | Effect.Effect<unknown>;

export const makeServers = Effect.fn("makeServers")(function* (options?: {
  readonly box?: typeof box;
}) {
  const path = yield* Path.Path;
  const { root, laptopRepo, boxRepo } = yield* makeRepos;
  const turnsThere = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
  const turnsHere = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
  const there = options?.box ?? box;

  // The box.
  const state = path.join(root, "box-state");
  const layerConfig = ServerConfig.layerTest(process.cwd(), state);
  const layerSecrets = ServerSecretStore.layer.pipe(Layer.provideMerge(layerConfig));
  const orchestration = yield* layerOrchestration("box", boxRepo, turnsThere).pipe(
    Layer.provide(layerSecrets),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.build,
  );
  const layerCore = Layer.succeedContext(orchestration);
  const layerSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
    Layer.provideMerge(seedProject(boxProject, boxRepo)),
    Layer.provide(layerConfig),
    Layer.provide(PeerMcpClient.layer.pipe(Layer.provideMerge(PeerLinks.layer))),
    Layer.provide(serviceOf(there)),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(layerSecrets),
    Layer.provideMerge(layerCore),
    Layer.provide(VcsProcess.layer),
    Layer.provide(NodeCrypto.layer),
  );
  const boxServices = yield* Layer.build(layerSupport);
  /** A receiver as a restarted server has it: only what the database holds is left. */
  const startReceiver = Layer.build(
    ThreadArrivalLayer.layer.pipe(
      Layer.provide(Layer.succeedContext(boxServices)),
      Layer.provide(NodeCrypto.layer),
      Layer.fresh,
    ),
  );
  const receiver = yield* Ref.make(yield* startReceiver);
  const onLanding = yield* Ref.make<Effect.Effect<unknown>>(Effect.void);
  const current = Effect.map(Ref.get(receiver), (context) =>
    Context.get(context, ThreadArrival.ThreadArrival),
  );
  const arrival = ThreadArrival.ThreadArrival.of({
    part: (input) => Effect.flatMap(current, (service) => service.part(input)),
    land: (...input) =>
      Effect.flatMap(current, (service) => service.land(...input)).pipe(
        Effect.tap(() => Effect.flatten(Ref.get(onLanding))),
      ),
    settle: (...input) => Effect.flatMap(current, (service) => service.settle(...input)),
    sweep: Effect.flatMap(current, (service) => service.sweep),
    whileLanding: (id, write) =>
      Effect.flatMap(current, (service) => service.whileLanding(id, write)),
  });
  const layerArrival = Layer.merge(
    Layer.succeed(ThreadArrival.ThreadArrival, arrival),
    Layer.succeed(ThreadImportPartTool.ThreadArrivalParts, { part: arrival.part }),
  );
  const layerUploads = Layer.succeedContext(
    yield* Layer.mergeAll(AssetSigner.layer, DocumentText.layer).pipe(
      Layer.provide(layerSecrets),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.build,
    ),
  );
  const tools = Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerProjectRegistration,
    McpHttpServer.layerAttachmentToolkit,
    McpHttpServer.toolkitRegistration(
      ThreadImportPartTool.ThreadImportPartToolkit,
      ThreadImportPartTool.layer,
    ),
  ).pipe(
    Layer.provide(ThreadImportService.layer.pipe(Layer.provide(layerArrival))),
    Layer.provide(layerArrival),
    Layer.provide(HandoffImport.layer.pipe(Layer.provide(HandoffGit.layer))),
    Layer.provide(layerUploads),
    Layer.provide(layerProviders),
    // Uploads are stored where the served box's own upload route puts them.
    Layer.provide(Layer.succeedContext(Context.omit(ServerConfig.ServerConfig)(boxServices))),
    Layer.provide(serviceOf(there)),
    Layer.provide(VcsProcess.layer),
    Layer.provide(NodeCrypto.layer),
  );
  const peer = yield* servePeer(there, tools, ServerHttp.layerAttachmentUploadRoute).pipe(
    Effect.provide(Layer.merge(layerCore, layerUploads)),
  );

  // The laptop.
  const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
  const hereCore = yield* layerOrchestration("laptop", laptopRepo, turnsHere).pipe(
    Layer.provideMerge(
      ServerSecretStore.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), path.join(root, "laptop-state"))),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
    Layer.build,
  );
  const parts = yield* Ref.make<
    ReadonlyArray<ThreadImportPartInput["part"] | { readonly type: "import" }>
  >([]);
  const waiting = yield* Deferred.make<void>();
  const discarded = yield* Deferred.make<void>();
  const fates = yield* Ref.make<ReadonlyArray<Fate>>([]);
  const lost = new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "The linked environment stopped answering.",
  });
  const layerForwarding = Layer.effect(
    PeerForwarding.PeerForwarding,
    Effect.gen(function* () {
      const real = yield* PeerForwarding.PeerForwarding;
      return PeerForwarding.PeerForwarding.of({
        ...real,
        call: (scope, tool, environmentId, input) =>
          tool.name !== "t3_thread_import_part" && tool.name !== "t3_thread_import"
            ? real.call(scope, tool, environmentId, input)
            : Effect.gen(function* () {
                const fate = yield* Ref.modify(fates, ([next = "arrives" as const, ...rest]) => [
                  next,
                  rest,
                ]);
                const part = (input as Partial<ThreadImportPartInput>).part ?? {
                  type: "import" as const,
                };
                if (fate === "lost") return yield* lost;
                if (fate === "never answered") {
                  yield* Deferred.succeed(waiting, undefined);
                  return yield* Effect.never;
                }
                yield* Ref.update(parts, (seen) => [...seen, part]);
                if (Effect.isEffect(fate)) yield* fate;
                const reply = yield* real.call(scope, tool, environmentId, input);
                if (fate === "arrives unanswered") {
                  yield* Deferred.succeed(waiting, undefined);
                  return yield* Effect.never;
                }
                if (part.type === "discard") yield* Deferred.succeed(discarded, undefined);
                return fate === "reply lost" ? yield* lost : reply;
              }),
      });
    }),
  ).pipe(Layer.provide(PeerForwarding.layer));
  /** The laptop's half of moves, as each start of its server builds it. */
  const startSender = Layer.build(
    ThreadHandoff.layer.pipe(
      Layer.provideMerge(ThreadDeparture.layer),
      Layer.provide(FamilyLinks.layer),
      Layer.provideMerge(layerForwarding),
      Layer.provide(HandoffGit.layer),
      Layer.provideMerge(McpToolkitSupport.layerMcpToolkitSupport),
      Layer.provide(seedProject(laptopProject, laptopRepo)),
      Layer.provide(serviceOf(laptop)),
      // Only the links: the linking half has a database of its own, where a server has one.
      Layer.provide(
        Layer.succeedContext(
          Context.pick(PeerLinks.PeerLinks, PeerMcpClient.PeerMcpClient)(linking),
        ),
      ),
      Layer.provide(Layer.succeedContext(hereCore)),
      Layer.provide(VcsProcess.layer),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(FetchHttpClient.layer),
      Layer.provideMerge(NodeServices.layer),
      Layer.fresh,
    ),
  ).pipe(Effect.provideService(ThreadDeparture.PartRetrySchedule, Schedule.spaced("5 millis")));
  const firstStart = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(firstStart, Exit.void));
  const here = yield* startSender.pipe(Effect.provideService(Scope.Scope, firstStart));
  /** Stops the laptop's half at once and starts it again on the same database. */
  const restartLaptop = Scope.close(firstStart, Exit.void).pipe(
    Effect.andThen(startSender),
    Effect.flatMap((next) => Context.get(next, ThreadHandoff.ThreadHandoff).start_()),
  );
  const shared = Context.pick(
    Orchestrator.OrchestratorV2,
    ProjectionStore.ProjectionStoreV2,
    SqlClient.SqlClient,
  );
  const links = Context.get(linking, PeerLinks.PeerLinks);
  return {
    laptopRepo,
    parts,
    fates,
    /** Runs on the box while an import writes its thread. */
    onLanding,
    /** The box answered that it dropped what had arrived. */
    discarded,
    link: (access: "full-access" | "auto" = "full-access") => linkTo(links, peer, access),
    /** A part went out that gets no answer. */
    waiting,
    restartLaptop,
    restartBox: Effect.flatMap(startReceiver, (next) => Ref.set(receiver, next)),
    a: {
      context: shared(hereCore),
      environment: laptop,
      sql: Context.get(hereCore, SqlClient.SqlClient),
      sink: Context.get(hereCore, EventSink.EventSinkV2),
      orchestrator: Context.get(hereCore, Orchestrator.OrchestratorV2),
      projections: Context.get(hereCore, ProjectionStore.ProjectionStoreV2),
      handoff: Context.get(here, ThreadHandoff.ThreadHandoff),
      tasks: Context.get(here, ScheduledTaskService.ScheduledTaskService),
      turns: turnsHere,
    },
    b: {
      context: shared(orchestration),
      environment: there,
      sql: Context.get(orchestration, SqlClient.SqlClient),
      sink: Context.get(orchestration, EventSink.EventSinkV2),
      orchestrator: Context.get(orchestration, Orchestrator.OrchestratorV2),
      projections: Context.get(orchestration, ProjectionStore.ProjectionStoreV2),
      search: Context.get(
        yield* ThreadSearch.layer.pipe(
          Layer.provide(Layer.succeedContext(boxServices)),
          Layer.build,
        ),
        ThreadSearch.ThreadSearch,
      ),
      tasks: Context.get(boxServices, ScheduledTaskService.ScheduledTaskService),
      arrival,
      turns: turnsThere,
    },
  };
});

/** Follows this side's watched pull requests, which look as `read` says. */
export const startWatches = Effect.fn("startWatches")(function* (
  side: Pick<Side, "context">,
  read: Effect.Effect<PullRequestDetail>,
) {
  const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
    Effect.provide(
      Layer.mergeAll(
        AgentPullRequestEnds.layer,
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(PullRequestWatchReactor.PullRequestWatchSource, {
          detail: () => read,
          activity: () =>
            Effect.succeed({
              comments: [],
              commentCount: 0,
              commentsTruncated: false,
              reviewThreads: [],
              commits: [],
            }),
          threadComments: () => Effect.succeed({ comments: [], nextCursor: null, hasMore: false }),
          checks: () => Effect.die("unused"),
          pollsChecks: () => false,
          watchFingerprint: () => Effect.succeed(null),
          invalidate: () => Effect.void,
          changes: () => Effect.succeed(Stream.never),
          withSharedProjectReads: (effect) => effect,
        }),
      ).pipe(Layer.provideMerge(Layer.succeedContext(side.context))),
    ),
  );
  yield* reactor.start();
  return reactor;
});

const parsed = (body: Uint8Array) => JSON.parse(new TextDecoder().decode(body));

/** A minute passes in a second. */
const SPEED = 60;
const fastClock = Effect.map(Clock.Clock, (real): Clock.Clock => {
  const base = real.currentTimeMillisUnsafe();
  const millis = () => base + (real.currentTimeMillisUnsafe() - base) * SPEED;
  // By prototype, since its other clocks are methods of a class.
  return Object.assign(Object.create(real) as Clock.Clock, {
    currentTimeMillisUnsafe: millis,
    currentTimeMillis: Effect.sync(millis),
    currentTimeNanosUnsafe: () => BigInt(Math.round(millis())) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(Math.round(millis())) * 1_000_000n),
    sleep: (duration: Duration.Duration) =>
      real.sleep(Duration.millis(Duration.toMillis(duration) / SPEED)),
  });
});

/** This side's notifications to one phone, on a clock that runs fast. Gives what rang so far. */
export const startPush = Effect.fn("startPush")(function* (
  side: Pick<Side, "context" | "environment">,
) {
  const rang: Array<string> = [];
  const secrets = new Map<string, Uint8Array>();
  const clock = yield* fastClock;
  const push = yield* LeadPushFork.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        serviceOf(side.environment),
        Layer.succeed(ServerSecretStore.ServerSecretStore, {
          get: (name: string) => Effect.sync(() => Option.fromUndefinedOr(secrets.get(name))),
          set: (name: string, value: Uint8Array) => Effect.sync(() => secrets.set(name, value)),
        } as unknown as ServerSecretStore.ServerSecretStore["Service"]),
        Layer.succeed(BackgroundPolicy.BackgroundPolicy, {
          snapshot: Effect.succeed({ leases: [] }),
        } as unknown as BackgroundPolicy.BackgroundPolicy["Service"]),
        Layer.succeed(PhoneUse, {
          lastAt: Effect.succeed(Number.NEGATIVE_INFINITY),
          openedAt: Effect.succeed(Number.NEGATIVE_INFINITY),
          note: Effect.void,
        }),
        Layer.succeed(HostProcess.Environment, { T3CODE_FEATURE_FLAGS: "lead_push" }),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              const { body } = request.body as { readonly body: Uint8Array };
              const messages = parsed(body);
              const sends = request.url.endsWith("/send");
              // One without a title only takes others off the phone.
              if (sends)
                rang.push(
                  ...messages.flatMap((one: { title?: string; subtitle?: string; body: string }) =>
                    one.title === undefined ? [] : [`${one.subtitle} ${one.body}`],
                  ),
                );
              const data = sends ? messages.map(() => ({ status: "ok", id: "ticket" })) : {};
              return HttpClientResponse.fromWeb(request, Response.json({ data }));
            }),
          ),
        ),
      ).pipe(Layer.provideMerge(Layer.succeedContext(side.context))),
    ),
    Effect.provideService(Clock.Clock, clock),
  );
  yield* push
    .set("session", { token: "ExponentPushToken[phone]", on: true, includeQuestion: true })
    .pipe(Effect.provideService(Clock.Clock, clock));
  return { rang, clock };
});

export type Side = Effect.Success<ReturnType<typeof makeServers>>["a" | "b"];

export const send = (
  side: Pick<Side, "orchestrator">,
  threadId: ThreadId,
  id: string,
  text: string,
) =>
  side.orchestrator.dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:${id}`),
    threadId,
    messageId: MessageId.make(`message:${id}`),
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  });

export const until = (
  side: Pick<Side, "orchestrator">,
  id: ThreadId,
  done: (projection: OrchestrationV2ThreadProjection) => boolean,
) =>
  side.orchestrator.streamStoredEvents.pipe(
    Stream.filter((stored) => stored.event.threadId === id),
    Stream.mapEffect(() => side.orchestrator.getThreadProjection(id)),
    Stream.filter(done),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.orDie,
  );

/** An open question of the lead that waits for no turn. */
export const cardEvents = (
  threadId: ThreadId,
  id: RuntimeRequestId,
  question: string,
  ordinal: number,
  now: DateTime.Utc,
): ReadonlyArray<OrchestrationV2DomainEvent> => {
  const nodeId = NodeId.make(`node:${id}`);
  const place = { threadId, runId: null, providerThreadId: null, providerTurnId: null };
  return [
    {
      id: EventId.make(`seed:node:${id}`),
      type: "node.updated",
      threadId,
      nodeId,
      occurredAt: now,
      payload: {
        ...place,
        id: nodeId,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "user_input_request",
        status: "waiting",
        countsForRun: false,
        nativeItemRef: null,
        runtimeRequestId: id,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    },
    {
      id: EventId.make(`seed:card:${id}`),
      type: "turn-item.updated",
      threadId,
      nodeId,
      occurredAt: now,
      payload: {
        ...place,
        id: TurnItemId.make(`turn-item:${id}`),
        nodeId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "waiting",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "user_input_request",
        requestId: id,
        questions: [
          {
            id: "color",
            header: "Color",
            question,
            options: [
              { label: "Blue", description: "Blue" },
              { label: "Red", description: "Red" },
            ],
          },
        ],
        responseMode: "message",
      },
    },
    {
      id: EventId.make(`seed:request:${id}`),
      type: "runtime-request.updated",
      threadId,
      nodeId,
      occurredAt: now,
      payload: {
        id,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: null,
      },
    },
  ];
};

/** A lead's fresh start, whose first message holds its brief. */
export const briefEvents = (
  threadId: ThreadId,
  brief: StoredBrief,
  now: DateTime.Utc,
): ReadonlyArray<OrchestrationV2DomainEvent> => {
  const runId = RunId.make("run:fresh");
  const messageId = MessageId.make(`${FRESH_MESSAGE_PREFIX}run:note`);
  return [
    {
      id: EventId.make("seed:fresh-message"),
      type: "message.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: {
        createdBy: "agent",
        creationSource: "server",
        id: messageId,
        threadId,
        runId,
        nodeId: null,
        role: "user",
        text: renderBrief(brief),
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
      },
    },
    {
      id: EventId.make("seed:fresh-run"),
      type: "run.created",
      threadId,
      runId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: {
        id: runId,
        threadId,
        ordinal: 50,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: messageId,
        rootNodeId: null,
        activeAttemptId: null,
        status: "completed",
        freshContext: true,
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      },
    },
  ];
};
