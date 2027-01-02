/** Fork: any number of real servers, linked as a test says, each of which can move threads and stop. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  type EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import { LEAD_THREAD_TAG } from "@t3tools/shared/leadThreads";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import type { CapturedTurn } from "../../../testkit/CapturingCodexAdapter.ts";
import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerHttp from "../../http.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as ThreadFamilyTool from "../../mcp/ThreadFamilyTool.ts";
import * as ThreadImportPartTool from "../../mcp/ThreadImportPartTool.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { parentOf } from "../../orchestration-v2/FamilyUpdateFork.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "../PeerLinks.testkit.ts";
import * as PeerMcpClient from "../PeerMcpClient.ts";
import * as RemoteDelegation from "../RemoteDelegation.ts";
import * as FamilyLinksLayer from "./familyLinksLayerFork.ts";
import * as FamilyLinks from "./FamilyLinksFork.ts";
import * as FamilyMove from "./FamilyMoveFork.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import * as LeadHears from "./LeadHearsFork.ts";
import * as ThreadArrivalLayer from "./threadArrivalLayerFork.ts";
import * as ThreadArrival from "./ThreadArrivalFork.ts";
import * as ThreadDeparture from "./ThreadDepartureFork.ts";
import * as ThreadHandoff from "./ThreadHandoff.ts";
import {
  git,
  layerOrchestration,
  layerProviders,
  makeRepos,
  modelSelection,
  seedProject,
  serviceOf,
  until,
} from "./WholeThreadMoveFork.testkit.ts";

const NEW = {
  wholeThreadImport: true,
  familyLinks: true,
  familyMove: true,
  runScopedThreadWait: true,
};

/** Where a call that changes links or brings a thread stops, for a test to restart machines there. */
export interface Stop {
  readonly tool: string;
  readonly when: "before" | "after";
  /** Only for this kind of family change, or this part of a thread that moves. */
  readonly change?: string;
  /** Goes on after this instead of hanging, or fails with it. */
  readonly run?: Effect.Effect<unknown, OrchestratorMcpFailure>;
}

export const makeNetwork = Effect.fn("makeNetwork")(function* () {
  const { root, laptopRepo } = yield* makeRepos;
  const path = yield* Path.Path;
  const off = new Set<string>();
  const stop = yield* Ref.make<Stop | undefined>(undefined);
  const stopped = yield* Ref.make(yield* Deferred.make<void>());
  const calls: Array<string> = [];

  const machine = Effect.fn("machine")(
    function* (name: string, options?: { readonly old?: true }) {
      const descriptor = descriptorOf(
        `environment-${name.toLowerCase()}`,
        name,
        options?.old ? { runScopedThreadWait: true } : NEW,
      );
      const { environmentId } = descriptor;
      const project = ProjectId.make(`project:${name.toLowerCase()}`);
      const repo = path.join(root, `repo-${name}`);
      yield* git(root, ["clone", "--quiet", laptopRepo, repo]);
      yield* git(repo, ["remote", "set-url", "origin", "https://example.com/team/app.git"]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const hold = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      const layerSecrets = ServerSecretStore.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), path.join(root, `state-${name}`))),
      );
      const core = yield* layerOrchestration(name, repo, turns, Effect.flatten(Ref.get(hold))).pipe(
        Layer.provideMerge(layerSecrets),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.build,
      );
      const linking = yield* Layer.build(layerLinkingEnvironment(descriptor));
      const realLinks = Context.get(linking, PeerLinks.PeerLinks);
      const isOff = (id: string) => off.has(id) || off.has(environmentId);
      const layerLinks = Layer.merge(
        Layer.succeedContext(Context.pick(PeerMcpClient.PeerMcpClient)(linking)),
        Layer.succeed(PeerLinks.PeerLinks, {
          ...realLinks,
          resolve: (id) =>
            isOff(id)
              ? Effect.fail(
                  new PeerLinkError({
                    reason: "unreachable",
                    message: "The machine does not answer.",
                  }),
                )
              : realLinks.resolve(id),
          list: Effect.map(realLinks.list, (all) =>
            all.map((link) =>
              isOff(link.environmentId) ? { ...link, status: "unreachable" as const } : link,
            ),
          ),
        }),
      );
      const support = yield* McpToolkitSupport.layerMcpToolkitSupport.pipe(
        Layer.provideMerge(seedProject(project, repo)),
        Layer.provide(layerLinks),
        Layer.provide(serviceOf(descriptor)),
        Layer.provide(FetchHttpClient.layer),
        Layer.provideMerge(Layer.succeedContext(core)),
        Layer.provide(VcsProcess.layer),
        Layer.provide(NodeCrypto.layer),
        Layer.build,
      );
      const layerForwarding = Layer.effect(
        PeerForwarding.PeerForwarding,
        Effect.gen(function* () {
          const real = yield* PeerForwarding.PeerForwarding;
          const gone = new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "The linked environment stopped answering.",
          });
          const reach = <A>(to: EnvironmentId, call: Effect.Effect<A, OrchestratorMcpFailure>) =>
            Effect.suspend(() =>
              off.has(to) || off.has(environmentId) ? Effect.fail(gone) : call,
            );
          return PeerForwarding.PeerForwarding.of({
            links: real.links,
            readThread: (scope, to, input) => reach(to, real.readThread(scope, to, input)),
            interruptThread: (scope, to, input) =>
              reach(to, real.interruptThread(scope, to, input)),
            waitForThread: (scope, to, input, cursor) =>
              reach(to, real.waitForThread(scope, to, input, cursor)),
            call: (scope, tool, to, input) =>
              Effect.gen(function* () {
                const { change, part } = input as {
                  readonly change?: { readonly type: string };
                  readonly part?: { readonly type: string };
                };
                const at = yield* Ref.get(stop);
                const isAt =
                  at !== undefined &&
                  at.tool === tool.name &&
                  (at.change === undefined || at.change === (change ?? part)?.type);
                const wait = Effect.gen(function* () {
                  yield* Ref.set(stop, undefined);
                  yield* Deferred.succeed(yield* Ref.get(stopped), undefined);
                  return yield* at?.run ?? Effect.never;
                });
                if (isAt && at.when === "before") yield* wait;
                calls.push(`${name}>${to}:${tool.name}${change ? `:${change.type}` : ""}`);
                const reply = yield* reach(to, real.call(scope, tool, to, input));
                if (isAt && at.when === "after") yield* wait;
                return reply;
              }),
          });
        }),
      ).pipe(Layer.provide(PeerForwarding.layer));
      /** What a start of this server builds on what its database holds. */
      const build = Effect.gen(function* () {
        const context = yield* Layer.build(
          FamilyMove.layer.pipe(
            Layer.provideMerge(ThreadHandoff.layer),
            Layer.provideMerge(ThreadDeparture.layer),
            Layer.provideMerge(RemoteDelegation.layer),
            Layer.provideMerge(FamilyLinksLayer.layer),
            Layer.provideMerge(ThreadArrivalLayer.layer),
            Layer.provideMerge(layerForwarding),
            Layer.provide(HandoffGit.layer),
            Layer.provide(layerProviders),
            Layer.provide(layerLinks),
            Layer.provide(Layer.succeedContext(support)),
            Layer.provide(serviceOf(descriptor)),
            Layer.provide(VcsProcess.layer),
            Layer.provide(NodeCrypto.layer),
            Layer.provide(FetchHttpClient.layer),
            Layer.provideMerge(NodeServices.layer),
            Layer.fresh,
          ),
        );
        yield* Context.get(context, RemoteDelegation.RemoteDelegation).start();
        return context;
      }).pipe(
        Effect.provideService(ThreadDeparture.PartRetrySchedule, Schedule.spaced("5 millis")),
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, Schedule.spaced("20 millis")),
      );
      const scope = yield* Ref.make(yield* Scope.make());
      const running = yield* Ref.make(
        yield* Effect.provideService(build, Scope.Scope, yield* Ref.get(scope)),
      );
      const now = Ref.get(running);
      const turnOff = Effect.gen(function* () {
        off.add(environmentId);
        yield* Scope.close(yield* Ref.get(scope), Exit.void);
      });
      const turnOn = Effect.gen(function* () {
        off.delete(environmentId);
        yield* Ref.set(scope, yield* Scope.make());
        const next = yield* Effect.provideService(build, Scope.Scope, yield* Ref.get(scope));
        yield* Ref.set(running, next);
        yield* Context.get(next, ThreadHandoff.ThreadHandoff).start_();
      });
      yield* Effect.addFinalizer(() =>
        Effect.flatMap(Ref.get(scope), (last) => Scope.close(last, Exit.void)),
      );

      const arrival = Effect.map(now, (context) =>
        Context.get(context, ThreadArrival.ThreadArrival),
      );
      const layerArrival = Layer.merge(
        Layer.succeed(ThreadArrival.ThreadArrival, {
          part: (input) => Effect.flatMap(arrival, (service) => service.part(input)),
          land: (...input) => Effect.flatMap(arrival, (service) => service.land(...input)),
          settle: (id) => Effect.flatMap(arrival, (service) => service.settle(id)),
          sweep: Effect.flatMap(arrival, (service) => service.sweep),
          whileLanding: (id, write) =>
            Effect.flatMap(arrival, (service) => service.whileLanding(id, write)),
        }),
        Layer.succeed(ThreadImportPartTool.ThreadArrivalParts, {
          part: (input) => Effect.flatMap(arrival, (service) => service.part(input)),
        }),
      );
      const family = Effect.map(now, (context) => Context.get(context, FamilyLinks.FamilyLinks));
      const hears = Effect.map(now, (context) => Context.get(context, LeadHears.LeadHears));
      const layerUploads = Layer.succeedContext(
        yield* Layer.mergeAll(AssetSigner.layer, DocumentText.layer).pipe(
          Layer.provide(layerSecrets),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          Layer.build,
        ),
      );
      const tools = Layer.mergeAll(
        McpHttpServer.layerOrchestratorToolkit,
        McpHttpServer.layerThreadToolkit,
        McpHttpServer.layerProjectRegistration,
        McpHttpServer.layerAttachmentToolkit,
        McpHttpServer.toolkitRegistration(
          ThreadImportPartTool.ThreadImportPartToolkit,
          ThreadImportPartTool.layer,
        ),
        McpHttpServer.toolkitRegistration(
          ThreadFamilyTool.ThreadFamilyToolkit,
          ThreadFamilyTool.layer,
        ),
      ).pipe(
        Layer.provide(
          Layer.succeed(ThreadFamilyTool.ThreadFamily, {
            receive: (session, input) =>
              Effect.flatMap(family, (service) => service.receive(session, input)),
            isLeaving: (as, source) =>
              Effect.flatMap(family, (service) => service.isLeaving(as, source)),
            hears: (...input) => Effect.flatMap(hears, (service) => service.receive(...input)),
          }),
        ),
        Layer.provide(ThreadImportService.layer.pipe(Layer.provide(layerArrival))),
        Layer.provide(layerArrival),
        Layer.provide(HandoffImport.layer.pipe(Layer.provide(HandoffGit.layer))),
        Layer.provide(layerUploads),
        Layer.provide(layerProviders),
        Layer.provide(Layer.succeedContext(Context.omit(ServerConfig.ServerConfig)(support))),
        Layer.provide(layerLinks),
        Layer.provide(serviceOf(descriptor)),
        Layer.provide(VcsProcess.layer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(FetchHttpClient.layer),
      );
      const peer = yield* servePeer(descriptor, tools, ServerHttp.layerAttachmentUploadRoute).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeedContext(core),
            layerUploads,
            Layer.succeedContext(yield* Layer.build(NodeHttpServer.layerTest)),
          ),
        ),
      );
      return {
        name,
        environmentId,
        project,
        repo,
        turns,
        hold,
        peer,
        links: Context.get(linking, PeerLinks.PeerLinks),
        sql: Context.get(core, SqlClient.SqlClient),
        sink: Context.get(core, EventSink.EventSinkV2),
        eventStore: Context.get(core, EventStore.EventStoreV2),
        orchestrator: Context.get(core, Orchestrator.OrchestratorV2),
        projections: Context.get(core, ProjectionStore.ProjectionStoreV2),
        family,
        hears,
        handoff: Effect.map(now, (context) => Context.get(context, ThreadHandoff.ThreadHandoff)),
        moves: Effect.map(now, (context) => Context.get(context, FamilyMove.FamilyMove)),
        forwarding: Effect.map(now, (context) =>
          Context.get(context, PeerForwarding.PeerForwarding),
        ),
        remote: Effect.map(now, (context) =>
          Context.get(context, RemoteDelegation.RemoteDelegation),
        ),
        turnOff,
        turnOn,
        restart: Effect.andThen(turnOff, turnOn),
      };
      // Its own layers, or the machines of one test would share an identity.
    },
    Effect.provideServiceEffect(Layer.CurrentMemoMap, Layer.makeMemoMap),
  );
  return {
    machine,
    calls,
    /** Stops the next such call; `reached` completes once it hangs there. */
    stopAt: (at: Stop) =>
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>();
        yield* Ref.set(stopped, reached);
        yield* Ref.set(stop, at);
        return Deferred.await(reached);
      }),
    link: (from: Machine, to: Machine, access: Parameters<typeof linkTo>[2] = "full-access") =>
      linkTo(from.links, to.peer, access),
  };
});

export type Network = Effect.Success<ReturnType<typeof makeNetwork>>;
export type Machine = Effect.Success<ReturnType<Network["machine"]>>;

export const create = (on: Machine, id: string, tags: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make(id);
    yield* on.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:create:${id}`),
      threadId,
      projectId: on.project,
      title: id,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: on.repo,
    });
    for (const tag of tags)
      yield* on.orchestrator.dispatch({
        type: "thread.tag.set",
        commandId: CommandId.make(`command:tag:${id}:${tag}`),
        threadId,
        tag,
        tagged: true,
      });
    return threadId;
  });
export const createLead = (on: Machine, id: string) => create(on, id, [LEAD_THREAD_TAG]);

export const say = (on: Machine, threadId: ThreadId, text: string) =>
  on.orchestrator.dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:say:${threadId}:${text}`),
    threadId,
    messageId: MessageId.make(`message:say:${threadId}:${text}`),
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  });

/** A child on the parent's own machine, as delegating leaves it before its first turn. */
export const adopt = Effect.fn("adopt")(function* (on: Machine, parent: ThreadId, id: string) {
  const child = yield* create(on, id);
  const now = yield* DateTime.now;
  const task = NodeId.make(`node:task:${id}`);
  const { thread } = yield* on.projections.getThreadRecords(child, []);
  const { thread: above } = yield* on.projections.getThreadRecords(parent, []);
  yield* on.sink.write({
    events: [
      {
        id: EventId.make(`seed:task:${id}`),
        type: "subagent.updated",
        threadId: parent,
        nodeId: task,
        occurredAt: now,
        payload: {
          id: task,
          threadId: parent,
          runId: null,
          parentNodeId: task,
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: modelSelection.instanceId,
          providerThreadId: null,
          childThreadId: child,
          nativeTaskRef: null,
          prompt: `Do ${id}.`,
          title: id,
          model: modelSelection.model,
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
      },
      {
        id: EventId.make(`seed:lineage:${id}`),
        type: "thread.metadata-updated",
        threadId: child,
        occurredAt: now,
        payload: {
          ...thread,
          // A subagent starts as a copy of its parent.
          tags: above.tags,
          leadSince: above.leadSince,
          lineage: {
            parentThreadId: parent,
            relationshipToParent: "subagent",
            rootThreadId: parent,
          },
          forkedFrom: { type: "node", nodeId: task },
        },
      },
    ],
  });
  return child;
});

/** A child on another machine, started by the parent's own agent while its turn runs. */
export const delegate = Effect.fn("delegate")(function* (
  from: Machine,
  parent: ThreadId,
  to: Machine,
  title: string,
) {
  const { taskId } = yield* (yield* from.remote).delegate(
    {
      environmentId: from.environmentId,
      requestNamespace: `test:${title}`,
      thread: {
        threadId: parent,
        providerSessionId: ProviderSessionId.make("session"),
        providerInstanceId: modelSelection.instanceId,
      },
      client: undefined,
      capabilities: new Set(["orchestration"]),
      issuedAt: 0,
    },
    {
      task: `Do ${title}.`,
      title,
      mode: "background",
      clientRequestId: title,
      target: {
        environmentId: to.environmentId,
        projectId: to.project,
        providerInstanceId: modelSelection.instanceId,
        model: modelSelection.model,
      },
    } as never,
  );
  const { subagents } = yield* from.projections.getThreadRecords(parent, ["subagents"]);
  return { taskId, child: subagents.find(({ id }) => id === taskId)!.remoteChild!.threadId };
});

export const move = Effect.fn("move")(function* (from: Machine, threadId: ThreadId, to: Machine) {
  const moved = yield* (yield* from.handoff).start({
    threadId,
    environmentId: to.environmentId,
    projectId: to.project,
  });
  if (moved.state !== "departed") throw new Error(`The move is ${moved.state}.`);
  return moved.threadId;
});

export const parentAt = (on: Machine, id: ThreadId) =>
  Effect.map(on.projections.getThreadRecords(id, []), ({ thread }) =>
    parentOf(thread, on.environmentId),
  );
/** The threads a parent's records name, each once, with whether they are done. */
export const at = (on: Machine, id: ThreadId) => ({
  environmentId: on.environmentId,
  threadId: id,
});
export const name = (on: Machine, id: ThreadId) => `${on.environmentId}/${id}`;
export const childrenAt = (on: Machine, id: ThreadId) =>
  Effect.map(on.projections.getThreadRecords(id, ["subagents"]), ({ subagents }) =>
    subagents.map(({ childThreadId, remoteChild, status, result }) => ({
      at:
        childThreadId === null
          ? `${remoteChild?.environmentId}/${remoteChild?.threadId}`
          : `${on.environmentId}/${childThreadId}`,
      status,
      result,
    })),
  );
const look = (on: Machine) => Effect.flatMap(on.family, (family) => family.look);
/** Runs what is due again now rather than after its wait. */
export const settle = (...machines: ReadonlyArray<Machine>) =>
  Effect.forEach(
    [...machines, ...machines],
    (on) =>
      Effect.andThen(
        Effect.orDie(on.sql`UPDATE t3_fork_family_updates SET next_at = ''`),
        look(on),
      ),
    { discard: true },
  );
export const saidTo = (on: Machine, id: ThreadId, text: string) =>
  Effect.map(on.projections.getThreadRecords(id, ["messages"]), ({ messages }) =>
    messages.filter((message) => message.text.includes(text)),
  );
/** Turns on this machine stay open until the returned effect runs. */
export const holdTurns = (on: Machine) =>
  Effect.gen(function* () {
    const done = yield* Deferred.make<void>();
    yield* Ref.set(on.hold, Deferred.await(done));
    return Effect.andThen(
      Ref.set(on.hold, Effect.void),
      Effect.asVoid(Deferred.succeed(done, undefined)),
    );
  });
/** Nothing runs there, so the thread may move or get another parent. */
export const quiet = (on: Machine, id: ThreadId) =>
  until(on, id, ({ runs }) => !runs.some(({ status }) => WORKING.has(status)));
const WORKING = new Set(["preparing", "starting", "running", "waiting"]);
export const running = (on: Machine, id: ThreadId) =>
  until(on, id, ({ runs }) => runs.some(({ status }) => status === "running"));
export const finished = (on: Machine, id: ThreadId) =>
  until(on, id, ({ runs }) => runs.length > 0 && runs.every((run) => run.status === "completed"));
