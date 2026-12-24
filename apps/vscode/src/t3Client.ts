import "./initializeI18n.ts";
import {
  decodeShellSnapshotText,
  decodeThreadSnapshotText,
  queuedRunForMessage,
  activeConversationRun,
  queuedConversationMessages,
  canPromoteQueuedConversation,
} from "./nativeConversation.ts";
import { appendOmegentT3ProductHandshake } from "./lib/omegentProductHandshake.ts";
import {
  integrationThreadView,
  integrationThreadShellView,
  type IntegrationThreadView as OrchestrationThread,
  type IntegrationThreadShellView as OrchestrationThreadShell,
} from "@t3tools/shared/integrationThreadView";
import { applyOrchestrationV2ProjectionEvent } from "@t3tools/client-runtime/state/orchestration-v2-projection";
// oxlint-disable effecttsgo/global-date, effecttsgo/global-fetch -- plain wall-clock timestamps outside the Effect clock; talks HTTP through the platform fetch
import {
  RuntimeRequestId,
  PlanId,
  type MessageId,
  type ApprovalRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { UploadChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts/environment";
import {
  EnvironmentAuthInvalidError,
  EnvironmentResourceNotFoundError,
} from "@t3tools/contracts/environmentHttp";
import type { VcsStatusResult } from "@t3tools/contracts/git";
import { DEFAULT_MODEL } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_RUNTIME_MODE,
  type RuntimeMode,
  type ProviderInteractionMode,
  type ProviderApprovalDecision,
  type ProviderUserInputAnswers,
} from "@t3tools/contracts/providerPolicy";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import { applyVcsStatusStreamEvent } from "./lib/gitStatus.ts";
import {
  appendOrchestrationProtocol,
  ConnectionBlockedError,
  orchestrationProtocolCompatibilityError,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import {
  executeEnvironmentHttpRequest,
  layerRemoteHttpClient,
  makeEnvironmentHttpApiGroupClient,
  RemoteEnvironmentAuthUndeclaredStatusError,
  RpcSessionFactory,
  rpcSessionFactoryLayer,
  type RpcSession,
} from "@t3tools/client-runtime/rpc";
import {
  bootstrapRemoteBearerSession,
  resolveRemoteWebSocketConnectionUrl,
} from "@t3tools/client-runtime/authorization";
import {
  environmentEndpointUrl,
  fetchRemoteEnvironmentDescriptor,
} from "@t3tools/client-runtime/environment";
import { applyShellStreamEvent } from "@t3tools/client-runtime/state/shell";

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";

import {
  T3AuthenticationError,
  isAuthenticationError,
  isConnectionBlockedError,
} from "./connectionErrors.ts";
import { newCommandId, newMessageId, newProjectId, newThreadId } from "./ids.ts";
import type { IdentitySnapshot, IdentityStatus, SessionIdentityClaim } from "./identity.ts";
import {
  detectServerCapabilities,
  type ServerCapabilities,
  UPSTREAM_SERVER_CAPABILITIES,
} from "./serverCompatibility.ts";

type ThreadListener = (thread: OrchestrationThread | null) => void;
type OrchestrationShellSnapshot = Omit<
  OrchestrationV2ShellSnapshot,
  "threads" | "archivedThreads"
> & { readonly threads: ReadonlyArray<OrchestrationThreadShell> };
type ShellListener = (shell: OrchestrationShellSnapshot) => void;
type ConnectionListener = (connected: boolean) => void;
type VcsStatusListener = (status: VcsStatusResult | null) => void;

type CompatibilityRpcClient = Record<
  string,
  ((payload: unknown) => Effect.Effect<unknown, Error>) | undefined
>;

function wsBaseUrl(httpBaseUrl: string): string {
  const url = new URL(httpBaseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

export function buildRpcSocketUrl(socketUrl: string): string {
  return appendOmegentT3ProductHandshake(appendOrchestrationProtocol(socketUrl));
}

export function localSocketUrl(httpBaseUrl: string): string {
  const url = new URL(wsBaseUrl(httpBaseUrl));
  url.pathname = "/ws";
  url.search = "";
  url.hash = "";
  return buildRpcSocketUrl(url.toString());
}

function normalizedPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/\/$/u, "").toLocaleLowerCase();
}

function messageFromCause(cause: unknown): string {
  if (cause instanceof Error && cause.message.trim() !== "") return cause.message;
  return String(cause);
}

const isEnvironmentAuthInvalidError = Schema.is(EnvironmentAuthInvalidError);
const isEnvironmentResourceNotFoundError = Schema.is(EnvironmentResourceNotFoundError);
const isRemoteEnvironmentAuthUndeclaredStatusError = Schema.is(
  RemoteEnvironmentAuthUndeclaredStatusError,
);

const clientRuntimeLayer = Layer.merge(
  rpcSessionFactoryLayer({}).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)),
  layerRemoteHttpClient((input, init) => globalThis.fetch(input, init)),
);

export class T3Client {
  readonly #log: (message: string) => void;
  readonly #runtime = ManagedRuntime.make(clientRuntimeLayer);
  #scope: Scope.Closeable | null = null;
  #session: RpcSession | null = null;
  #shellFiber: Fiber.Fiber<void, unknown> | null = null;
  #threadFiber: Fiber.Fiber<void, unknown> | null = null;
  #vcsStatusFiber: Fiber.Fiber<void, unknown> | null = null;
  #closedFiber: Fiber.Fiber<void, never> | null = null;
  #vcsStatus: VcsStatusResult | null = null;
  #vcsStatusCwd: string | null = null;
  #shell: OrchestrationV2ShellSnapshot | null = null;
  #projection: OrchestrationV2ThreadProjection | null = null;
  #activeThread: OrchestrationThread | null = null;
  #activeThreadSequence: number | null = null;
  #activeThreadId: ThreadId | null = null;
  #serverConfig: ServerConfig | null = null;
  #serverCapabilities: ServerCapabilities = UPSTREAM_SERVER_CAPABILITIES;
  #httpBaseUrl: string | null = null;
  #bearerToken: string | null = null;
  #connectionKey = "";
  #listeners = new Set<ThreadListener>();
  #shellListeners = new Set<ShellListener>();
  #connectionListeners = new Set<ConnectionListener>();
  #vcsStatusListeners = new Set<VcsStatusListener>();
  #shellWaiters = new Set<(snapshot: OrchestrationShellSnapshot) => void>();
  #threadWaiters = new Set<(thread: OrchestrationThread) => void>();

  constructor(log: (message: string) => void = () => {}) {
    this.#log = log;
  }

  get shell(): OrchestrationShellSnapshot | null {
    return this.#shell === null
      ? null
      : { ...this.#shell, threads: this.#shell.threads.map(integrationThreadShellView) };
  }

  get activeThread(): OrchestrationThread | null {
    return this.#activeThread;
  }

  get serverConfig(): ServerConfig | null {
    return this.#serverConfig;
  }

  get serverCapabilities(): ServerCapabilities {
    return { ...this.#serverCapabilities, queuedMessages: true };
  }

  onThreadChanged(listener: ThreadListener): { dispose(): void } {
    this.#listeners.add(listener);
    return { dispose: () => this.#listeners.delete(listener) };
  }

  onShellChanged(listener: ShellListener): { dispose(): void } {
    this.#shellListeners.add(listener);
    return { dispose: () => this.#shellListeners.delete(listener) };
  }

  onConnectionChanged(listener: ConnectionListener): { dispose(): void } {
    this.#connectionListeners.add(listener);
    return { dispose: () => this.#connectionListeners.delete(listener) };
  }

  /** Base URL of the connected server, for building deep links into the T3 web app. */
  get httpBaseUrl(): string | null {
    return this.#httpBaseUrl;
  }

  get vcsStatus(): VcsStatusResult | null {
    return this.#vcsStatus;
  }

  onVcsStatusChanged(listener: VcsStatusListener): { dispose(): void } {
    this.#vcsStatusListeners.add(listener);
    return { dispose: () => this.#vcsStatusListeners.delete(listener) };
  }

  /**
   * Tracks the git status of `cwd` for as long as the client lives, re-subscribing
   * across reconnects. Calling it again with the same checkout is a no-op.
   */
  watchVcsStatus(cwd: string): void {
    if (this.#vcsStatusCwd === cwd) return;
    this.#vcsStatusCwd = cwd;
    void this.#restartVcsStatusSubscription();
  }

  /** Host CPU/memory for the connected environment; null while disconnected. */
  async hostResourceSnapshot(): Promise<HostResourcesSnapshot | null> {
    const session = this.#session;
    if (session === null) return null;
    return this.#runtime.runPromise(session.client[WS_METHODS.serverGetHostResources]({}));
  }

  async waitForShell(): Promise<OrchestrationShellSnapshot> {
    if (this.#shell !== null) return this.shell!;
    return new Promise((resolve) => this.#shellWaiters.add(resolve));
  }

  async identityStatus(): Promise<IdentityStatus> {
    if (!this.#serverCapabilities.identity) {
      return {
        snapshot: { enabled: false, claimRequired: false, people: [] },
        claim: null,
      };
    }
    const client = this.#requireSession().client as unknown as CompatibilityRpcClient;
    const getSnapshot = client["identity.getSnapshot"];
    const getSessionClaim = client["identity.getSessionClaim"];
    if (getSnapshot === undefined || getSessionClaim === undefined) {
      return {
        snapshot: { enabled: false, claimRequired: false, people: [] },
        claim: null,
      };
    }
    const snapshot = (await this.#runtime.runPromise(getSnapshot({}))) as IdentitySnapshot;
    if (!snapshot.enabled) return { snapshot, claim: null };
    const result = (await this.#runtime.runPromise(getSessionClaim({}))) as {
      readonly claim: SessionIdentityClaim | null;
    };
    return { snapshot, claim: result.claim };
  }

  async claimIdentity(personId: string): Promise<SessionIdentityClaim> {
    const client = this.#requireSession().client as unknown as CompatibilityRpcClient;
    const claim = client["identity.claim"];
    if (claim === undefined)
      throw new Error("This T3 Code server does not support identity claims.");
    const result = (await this.#runtime.runPromise(claim({ personId, method: "typeahead" }))) as {
      readonly claim: SessionIdentityClaim;
    };
    return result.claim;
  }

  async waitForActiveThread(): Promise<OrchestrationThread> {
    if (this.#activeThread !== null) return this.#activeThread;
    return new Promise((resolve) => this.#threadWaiters.add(resolve));
  }

  async #runEffect<A, E>(
    effect: Effect.Effect<A, E, Layer.Success<typeof clientRuntimeLayer>>,
  ): Promise<A> {
    const exit = await this.#runtime.runPromiseExit(effect);
    if (Exit.isFailure(exit)) {
      throw Cause.squash(exit.cause);
    }
    return exit.value;
  }

  async fetchCompatibleDescriptor(httpBaseUrl: string): Promise<ExecutionEnvironmentDescriptor> {
    const normalizedBaseUrl = new URL(httpBaseUrl).toString();
    const descriptor = await this.#runEffect(
      fetchRemoteEnvironmentDescriptor({ httpBaseUrl: normalizedBaseUrl }),
    );
    const compatibilityError = orchestrationProtocolCompatibilityError(descriptor);
    if (compatibilityError !== null) {
      throw compatibilityError;
    }
    return descriptor;
  }

  async #checkUnauthenticatedSession(httpBaseUrl: string): Promise<boolean> {
    try {
      const state = await this.#runEffect(
        Effect.gen(function* () {
          const client = yield* makeEnvironmentHttpApiGroupClient(httpBaseUrl, "auth");
          return yield* executeEnvironmentHttpRequest(
            environmentEndpointUrl(httpBaseUrl, "/api/auth/session"),
            10_000,
            client.session({ headers: {} }),
          );
        }),
      );
      return state.authenticated;
    } catch (err) {
      if (
        isEnvironmentResourceNotFoundError(err) ||
        (isRemoteEnvironmentAuthUndeclaredStatusError(err) && err.status === 404)
      ) {
        return true;
      }
      throw err;
    }
  }

  async connect(httpBaseUrl: string, bearerToken?: string): Promise<void> {
    const startedAt = Date.now();
    const normalizedBaseUrl = new URL(httpBaseUrl).toString();
    const effectiveBearerToken =
      bearerToken !== undefined && bearerToken !== "" ? bearerToken : null;
    const key = `${normalizedBaseUrl}|${effectiveBearerToken ?? ""}`;
    if (this.#session !== null && this.#connectionKey === key) return;
    this.#log(`connect start endpoint=${normalizedBaseUrl}`);
    if (this.#httpBaseUrl !== null && this.#httpBaseUrl !== normalizedBaseUrl) {
      this.#activeThreadId = null;
    }
    await this.#closeConnection();

    const descriptor = await this.fetchCompatibleDescriptor(normalizedBaseUrl);
    const environmentId = descriptor.environmentId;
    const label = descriptor.label;
    let socketUrl: string;
    if (effectiveBearerToken !== null) {
      let rawSocketUrl: string;
      try {
        rawSocketUrl = await this.#runEffect(
          resolveRemoteWebSocketConnectionUrl({
            wsBaseUrl: wsBaseUrl(normalizedBaseUrl),
            httpBaseUrl: normalizedBaseUrl,
            bearerToken: effectiveBearerToken,
          }),
        );
      } catch (err) {
        if (isEnvironmentAuthInvalidError(err)) {
          throw new T3AuthenticationError({
            reason:
              err.reason === "missing_credential" ? "missing_credential" : "invalid_credential",
            endpoint: normalizedBaseUrl,
            serverLabel: label,
            cause: err,
          });
        }
        throw err;
      }
      socketUrl = buildRpcSocketUrl(rawSocketUrl);
    } else {
      const authenticated = await this.#checkUnauthenticatedSession(normalizedBaseUrl);
      if (!authenticated) {
        throw new T3AuthenticationError({
          reason: "missing_credential",
          endpoint: normalizedBaseUrl,
          serverLabel: label,
        });
      }
      socketUrl = localSocketUrl(normalizedBaseUrl);
    }
    const target = new PrimaryConnectionTarget({
      environmentId,
      label,
      httpBaseUrl: normalizedBaseUrl,
      wsBaseUrl: wsBaseUrl(normalizedBaseUrl),
    });
    const prepared: PreparedConnection = {
      environmentId,
      label,
      httpBaseUrl: normalizedBaseUrl,
      socketUrl,
      httpAuthorization:
        effectiveBearerToken === null ? null : { _tag: "Bearer", token: effectiveBearerToken },
      target,
      descriptor,
    };
    const scope = await this.#runtime.runPromise(Scope.make());
    try {
      const session = await this.#runEffect(
        Effect.gen(function* () {
          const factory = yield* RpcSessionFactory;
          const connected = yield* factory.connect(prepared);
          yield* connected.ready;
          return connected;
        }).pipe(Scope.provide(scope)),
      );
      const serverConfig = await this.#runEffect(session.initialConfig);
      const compatibilityClient = session.client as unknown as CompatibilityRpcClient;
      const identityProbe = compatibilityClient["identity.getSnapshot"];
      const serverCapabilities = await detectServerCapabilities(() => {
        if (identityProbe === undefined)
          return Promise.reject(new Error("identity RPC unavailable"));
        return this.#runtime.runPromise(identityProbe({}));
      });
      this.#log(`server compatibility=${serverCapabilities.forkExtensions ? "fork" : "upstream"}`);
      this.#log(`rpc ready in ${Date.now() - startedAt}ms endpoint=${normalizedBaseUrl}`);
      const shell = await this.#fetchShellSnapshot(
        normalizedBaseUrl,
        effectiveBearerToken ?? undefined,
        label,
      );
      // Commit state only after config and initial shell hydration succeed so a
      // failed handshake never leaves a closed session cached for future connects.
      this.#scope = scope;
      this.#session = session;
      this.#connectionKey = key;
      this.#serverConfig = serverConfig;
      this.#serverCapabilities = serverCapabilities;
      this.#httpBaseUrl = normalizedBaseUrl;
      this.#bearerToken = effectiveBearerToken;
      this.#shell = shell;
      for (const resolve of this.#shellWaiters) resolve(this.shell!);
      this.#shellWaiters.clear();
      for (const listener of this.#shellListeners) listener(this.shell!);
      this.#emitConnection(true);
      this.#startShellSubscription(session);
      if (this.#vcsStatusCwd !== null)
        this.#startVcsStatusSubscription(session, this.#vcsStatusCwd);
      if (this.#activeThreadId !== null)
        this.#startThreadSubscription(session, this.#activeThreadId);
      this.#closedFiber = this.#runtime.runFork(
        Effect.exit(session.closed).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (this.#session === session) {
                this.#session = null;
                this.#serverConfig = null;
                this.#connectionKey = "";
                this.#emitConnection(false);
              }
            }),
          ),
          Effect.asVoid,
        ),
      );
      this.#log(`connect complete in ${Date.now() - startedAt}ms endpoint=${normalizedBaseUrl}`);
    } catch (cause) {
      await this.#runtime.runPromise(Scope.close(scope, Exit.void));
      if (isAuthenticationError(cause) || isConnectionBlockedError(cause)) {
        throw cause;
      }
      throw new Error(`Could not connect to T3 Code: ${messageFromCause(cause)}`, { cause });
    }
  }

  /**
   * Exchanges a pairing credential for a bearer access token without
   * connecting, so callers can persist the token before establishing a
   * session.
   */
  async exchangePairingCredential(
    httpBaseUrl: string,
    credential: string,
  ): Promise<{ accessToken: string; expiresInSeconds: number }> {
    const startedAt = Date.now();
    this.#log(`pairing exchange start endpoint=${httpBaseUrl}`);
    const session = await this.#runEffect(
      bootstrapRemoteBearerSession({
        httpBaseUrl,
        credential,
        clientMetadata: { label: "T3 Code for VS Code", deviceType: "desktop" },
      }),
    );
    this.#log(`pairing exchange complete in ${Date.now() - startedAt}ms endpoint=${httpBaseUrl}`);
    return { accessToken: session.access_token, expiresInSeconds: session.expires_in };
  }

  projectsForWorktree(worktreePath: string): ReadonlyArray<OrchestrationProjectShell> {
    const shell = this.#shell;
    if (shell === null) return [];
    const target = normalizedPath(worktreePath);
    const projectIds = new Set(
      shell.threads
        .filter((thread) => {
          const project = shell.projects.find((candidate) => candidate.id === thread.projectId);
          return normalizedPath(thread.worktreePath ?? project?.workspaceRoot ?? "") === target;
        })
        .map((thread) => thread.projectId),
    );
    return shell.projects.filter(
      (project) => normalizedPath(project.workspaceRoot) === target || projectIds.has(project.id),
    );
  }

  threadsForWorktree(worktreePath: string): ReadonlyArray<OrchestrationThreadShell> {
    const shell = this.#shell;
    if (shell === null) return [];
    const target = normalizedPath(worktreePath);
    return shell.threads
      .filter((thread) => {
        const project = shell.projects.find((candidate) => candidate.id === thread.projectId);
        return normalizedPath(thread.worktreePath ?? project?.workspaceRoot ?? "") === target;
      })
      .map(integrationThreadShellView)
      .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async selectThread(threadId: ThreadId): Promise<void> {
    const session = this.#requireSession();
    this.#activeThreadId = threadId;
    this.#activeThread = null;
    this.#projection = null;
    this.#activeThreadSequence = null;
    this.#emitThread();
    await this.#stopThreadSubscription();
    await this.#loadThreadSnapshot(threadId);
    this.#startThreadSubscription(session, threadId);
  }

  async createThreadForWorktree(input: {
    readonly worktreePath: string;
    readonly title: string;
    readonly runtimeMode?: RuntimeMode;
    readonly interactionMode?: ProviderInteractionMode;
    readonly modelSelection?: ModelSelection;
  }): Promise<ThreadId> {
    const session = this.#requireSession();
    const createdAt = new Date().toISOString();
    let project = this.projectsForWorktree(input.worktreePath)[0];
    if (project === undefined) {
      const projectId = newProjectId();
      const modelSelection = input.modelSelection ?? this.#defaultModelSelection();
      await this.#runtime.runPromise(
        session.client[WS_METHODS.projectsMutate]({
          type: "project.create",
          commandId: newCommandId(),
          projectId,
          title: input.worktreePath.split(/[\\/]/u).at(-1) ?? "Workspace",
          workspaceRoot: input.worktreePath,
          defaultModelSelection: modelSelection,
        }),
      );
      project = {
        id: projectId,
        title: input.worktreePath.split(/[\\/]/u).at(-1) ?? "Workspace",
        workspaceRoot: input.worktreePath,
        defaultModelSelection: modelSelection,
        scripts: [],
        createdAt,
        updatedAt: createdAt,
      };
    }
    const threadId = newThreadId();
    const modelSelection =
      input.modelSelection ?? project.defaultModelSelection ?? this.#defaultModelSelection();
    const isProjectRoot =
      normalizedPath(project.workspaceRoot) === normalizedPath(input.worktreePath);
    await this.#dispatch({
      type: "thread.create",
      commandId: newCommandId(),
      threadId,
      projectId: project.id,
      title: input.title,
      modelSelection,
      runtimeMode: input.runtimeMode ?? DEFAULT_RUNTIME_MODE,
      interactionMode: input.interactionMode ?? "default",
      branch: null,
      worktreePath: isProjectRoot ? null : input.worktreePath,
      createdBy: "user",
      creationSource: "server",
    });
    this.#activeThreadId = threadId;
    this.#activeThread = null;
    this.#projection = null;
    this.#activeThreadSequence = null;
    await this.#stopThreadSubscription();
    this.#startThreadSubscription(session, threadId);
    return threadId;
  }

  async sendPrompt(input: {
    readonly threadId: ThreadId;
    readonly prompt: string;
    readonly runtimeMode?: RuntimeMode;
    readonly interactionMode?: ProviderInteractionMode;
    readonly sourceProposedPlan?: { readonly threadId: ThreadId; readonly planId: string };
    readonly modelSelection?: ModelSelection;
    readonly attachments?: ReadonlyArray<UploadChatAttachment>;
    /** Prefer a client-provided id so the webview can paint a pending queue chip. */
    readonly messageId?: MessageId;
  }): Promise<void> {
    const thread = this.#activeThread;
    const modelSelection =
      input.modelSelection ?? thread?.modelSelection ?? this.#defaultModelSelection();
    const interactionMode =
      input.interactionMode ?? thread?.interactionMode ?? ("default" as const);
    if (interactionMode !== thread?.interactionMode)
      await this.#dispatch({
        type: "thread.interaction-mode.set",
        commandId: newCommandId(),
        threadId: input.threadId,
        interactionMode,
      });
    if (input.runtimeMode !== undefined && input.runtimeMode !== thread?.runtimeMode)
      await this.#dispatch({
        type: "thread.runtime-mode.set",
        commandId: newCommandId(),
        threadId: input.threadId,
        runtimeMode: input.runtimeMode,
      });
    const messageId = input.messageId ?? newMessageId();
    const session = this.#requireSession();
    const attachments = input.attachments?.length
      ? (
          await this.#runtime.runPromise(
            session.client[WS_METHODS.assetsPersistChatAttachments]({
              threadId: input.threadId,
              messageId,
              attachments: input.attachments,
            }),
          )
        ).attachments
      : [];
    await this.#dispatch({
      type: "message.dispatch",
      commandId: newCommandId(),
      threadId: input.threadId,
      messageId,
      text: input.prompt,
      attachments,
      modelSelection,
      titleSeed: input.prompt.trim().slice(0, 80) || "New thread",
      createdBy: "user",
      creationSource: "server",
      sourceHint: { channel: "vscode" },
      dispatchMode: { type: "queue_after_active" },
      ...(input.sourceProposedPlan
        ? {
            sourcePlanRef: {
              threadId: input.sourceProposedPlan.threadId,
              planId: PlanId.make(input.sourceProposedPlan.planId),
            },
          }
        : {}),
    });
  }

  async resumeQueue(): Promise<void> {
    if (!this.#activeThreadId) throw new Error("Select a thread first.");
    await this.#dispatch({
      type: "queue.resume",
      commandId: newCommandId(),
      threadId: this.#activeThreadId,
    });
  }

  async steerQueuedMessage(messageId: MessageId): Promise<void> {
    if (!this.serverCapabilities.queuedMessages)
      throw new Error("Queued follow-ups require the T3 Code fork server.");
    const thread = this.#activeThread;
    if (thread === null) throw new Error("Select a T3 Code thread before steering its queue.");
    await this.#dispatch({
      type: "queued-message.promote-to-steer",
      commandId: newCommandId(),
      threadId: thread.id,
      queuedRunId: this.#queuedRun(messageId).id,
      targetRunId: this.#activeRun().id,
    });
  }

  async removeQueuedMessage(messageId: MessageId): Promise<void> {
    if (!this.serverCapabilities.queuedMessages)
      throw new Error("Queued follow-ups require the T3 Code fork server.");
    const thread = this.#activeThread;
    if (thread === null) throw new Error("Select a T3 Code thread before changing its queue.");
    await this.#dispatch({
      type: "queued-run.cancel",
      commandId: newCommandId(),
      threadId: thread.id,
      runId: this.#queuedRun(messageId).id,
    });
  }

  async updateQueuedMessage(messageId: MessageId, text: string): Promise<void> {
    if (!this.serverCapabilities.queuedMessages)
      throw new Error("Queued follow-ups require the T3 Code fork server.");
    const thread = this.#activeThread;
    if (thread === null) throw new Error("Select a T3 Code thread before changing its queue.");
    await this.#dispatch({
      type: "queued-run.edit",
      commandId: newCommandId(),
      threadId: thread.id,
      runId: this.#queuedRun(messageId).id,
      text,
    });
  }

  async setInteractionMode(interactionMode: ProviderInteractionMode): Promise<void> {
    const thread = this.#activeThread;
    if (thread === null)
      throw new Error("Select a T3 Code thread before changing interaction mode.");
    if (thread.interactionMode === interactionMode) return;
    await this.#dispatch({
      type: "thread.interaction-mode.set",
      commandId: newCommandId(),
      threadId: thread.id,
      interactionMode,
    });
  }

  async setModelSelection(modelSelection: ModelSelection): Promise<void> {
    const thread = this.#activeThread;
    if (thread === null) throw new Error("Select a T3 Code thread before changing models.");
    await this.#dispatch({
      type: "thread.model-selection.set",
      commandId: newCommandId(),
      threadId: thread.id,
      modelSelection,
    });
  }

  async archiveThread(threadId: ThreadId): Promise<void> {
    let subscription: { dispose(): void } | undefined;
    const archived = new Promise<void>((resolve) => {
      subscription = this.onShellChanged((shell) => {
        if (!shell.threads.some((thread) => thread.id === threadId)) {
          subscription?.dispose();
          resolve();
        }
      });
    });
    try {
      await this.#dispatch({
        type: "thread.archive",
        commandId: newCommandId(),
        threadId,
      });
    } catch (cause) {
      subscription?.dispose();
      throw cause;
    }
    await archived;
    if (this.#activeThreadId === threadId) {
      await this.#stopThreadSubscription();
      this.#activeThreadId = null;
      this.#activeThread = null;
      this.#projection = null;
      this.#activeThreadSequence = null;
      this.#emitThread();
    }
  }

  async createAttachmentUrl(attachmentId: string): Promise<string> {
    const session = this.#requireSession();
    const httpBaseUrl = this.#httpBaseUrl;
    if (httpBaseUrl === null) throw new Error("T3 Code is not connected.");
    const result = await this.#runtime.runPromise(
      session.client[WS_METHODS.assetsCreateUrl]({
        resource: { _tag: "attachment", attachmentId },
      }),
    );
    return new URL(result.relativeUrl, httpBaseUrl).toString();
  }

  async interrupt(): Promise<void> {
    const thread = this.#activeThread;
    if (thread === null) return;
    await this.#dispatch({
      type: "run.interrupt",
      holdQueue: true,
      commandId: newCommandId(),
      threadId: thread.id,
      runId: this.#activeRun().id,
    });
  }

  async respondToApproval(
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ): Promise<void> {
    const thread = this.#activeThread;
    if (thread === null) throw new Error("Select a T3 Code thread before responding.");
    await this.#dispatch({
      type: "runtime-request.respond",
      commandId: newCommandId(),
      threadId: thread.id,
      requestId: RuntimeRequestId.make(requestId),
      decision,
    });
  }

  async respondToUserInput(
    requestId: ApprovalRequestId,
    answers: ProviderUserInputAnswers,
  ): Promise<void> {
    const thread = this.#activeThread;
    if (thread === null) throw new Error("Select a T3 Code thread before responding.");
    await this.#dispatch({
      type: "runtime-request.respond",
      commandId: newCommandId(),
      threadId: thread.id,
      requestId: RuntimeRequestId.make(requestId),
      answers,
    });
  }

  async dispose(): Promise<void> {
    await this.#closeConnection();
    await this.#runtime.dispose();
  }

  #requireSession(): RpcSession {
    if (this.#session === null) throw new Error("T3 Code is not connected.");
    return this.#session;
  }

  #defaultModelSelection(): ModelSelection {
    const provider = this.#serverConfig?.providers.find(
      (candidate) => candidate.enabled && candidate.installed && candidate.models.length > 0,
    );
    return {
      instanceId: provider?.instanceId ?? ProviderInstanceId.make("codex"),
      model:
        provider?.models.find((model) => !model.isCustom)?.slug ??
        provider?.models[0]?.slug ??
        DEFAULT_MODEL,
    };
  }

  async #dispatch(command: OrchestrationV2Command): Promise<void> {
    const session = this.#requireSession();
    await this.#runtime.runPromise(
      session.client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](command),
    );
  }

  #startShellSubscription(session: RpcSession): void {
    const stream = session.client[ORCHESTRATION_V2_WS_METHODS.subscribeShell](
      this.#shell === null ? {} : { afterSequence: this.#shell.snapshotSequence },
    ).pipe(
      Stream.runForEach((item) =>
        Effect.sync(() => {
          if (item.kind === "snapshot-required") {
            this.#shell = null;
            if (this.#session === session) this.#startShellSubscription(session);
            return;
          }
          if (item.kind === "snapshot") this.#shell = item.snapshot;
          else if (item.kind === "synchronized") {
            // Status-only marker (parity with EnvironmentShellState.applyItem); no shell mutation.
          } else if (this.#shell !== null) this.#shell = applyShellStreamEvent(this.#shell, item);
          if (this.#shell !== null) {
            for (const resolve of this.#shellWaiters) resolve(this.shell!);
            this.#shellWaiters.clear();
            for (const listener of this.#shellListeners) listener(this.shell!);
          }
        }),
      ),
      Effect.tapCause((cause) => Effect.sync(() => this.#log(`shell stream failed ${cause}`))),
    );
    this.#shellFiber = this.#runtime.runFork(stream);
  }

  async #fetchShellSnapshot(
    httpBaseUrl: string,
    bearerToken?: string,
    label = "T3 Code",
  ): Promise<OrchestrationV2ShellSnapshot> {
    const startedAt = Date.now();
    const url = new URL("/api/orchestration/shell", httpBaseUrl);
    const headers =
      bearerToken === undefined || bearerToken === ""
        ? {}
        : { authorization: `Bearer ${bearerToken}` };
    const response = await globalThis.fetch(url, {
      headers: { ...headers, [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT },
    });
    if (!response.ok) {
      if (response.status === 401) {
        throw new T3AuthenticationError({
          reason:
            bearerToken !== undefined && bearerToken !== ""
              ? "invalid_credential"
              : "missing_credential",
          endpoint: httpBaseUrl,
          serverLabel: label,
        });
      }
      if (response.status === 426) {
        throw new ConnectionBlockedError({
          reason: "unsupported",
          detail: `This client is not compatible with T3 Code at ${label} (HTTP 426). Update T3 Code or the VS Code extension.`,
        });
      }
      throw new Error(`Could not load T3 Code threads (HTTP ${response.status}).`);
    }
    const shell = decodeShellSnapshotText(await response.text());
    this.#log(
      `shell HTTP complete in ${Date.now() - startedAt}ms projects=${shell.projects.length} threads=${shell.threads.length} sequence=${shell.snapshotSequence}`,
    );
    return shell;
  }

  #startVcsStatusSubscription(session: RpcSession, cwd: string): void {
    const stream = session.client[WS_METHODS.subscribeVcsStatus]({ cwd }).pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          this.#vcsStatus = applyVcsStatusStreamEvent(this.#vcsStatus, event);
          this.#emitVcsStatus();
        }),
      ),
      Effect.tapCause((cause) =>
        Effect.sync(() => this.#log(`vcs status stream failed cwd=${cwd} ${cause}`)),
      ),
    );
    this.#vcsStatusFiber = this.#runtime.runFork(stream);
  }

  async #restartVcsStatusSubscription(): Promise<void> {
    await this.#stopVcsStatusSubscription();
    const session = this.#session;
    const cwd = this.#vcsStatusCwd;
    if (session === null || cwd === null) return;
    this.#startVcsStatusSubscription(session, cwd);
  }

  async #stopVcsStatusSubscription(): Promise<void> {
    if (this.#vcsStatusFiber !== null) {
      await this.#runtime.runPromise(Fiber.interrupt(this.#vcsStatusFiber));
      this.#vcsStatusFiber = null;
    }
    // A fresh subscription replays a snapshot, so the accumulated status must not
    // carry over — `applyGitStatusStreamEvent` merges partial updates into it.
    if (this.#vcsStatus !== null) {
      this.#vcsStatus = null;
      this.#emitVcsStatus();
    }
  }

  #emitVcsStatus(): void {
    for (const listener of this.#vcsStatusListeners) listener(this.#vcsStatus);
  }

  #startThreadSubscription(session: RpcSession, threadId: ThreadId): void {
    const stream = session.client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
      threadId,
      ...(this.#activeThreadSequence === null ? {} : { afterSequence: this.#activeThreadSequence }),
    }).pipe(
      Stream.runForEach((item) =>
        Effect.sync(() => {
          if (item.kind === "snapshot") {
            this.#projection = item.projection;
            this.#activeThreadSequence = item.snapshotSequence;
          } else if (item.kind === "event") {
            this.#projection = applyOrchestrationV2ProjectionEvent(this.#projection, item.event);
            this.#activeThreadSequence = item.sequence;
          }
          this.#activeThread =
            this.#projection === null ? null : integrationThreadView(this.#projection);
          if (this.#activeThread !== null) {
            for (const resolve of this.#threadWaiters) resolve(this.#activeThread);
            this.#threadWaiters.clear();
          }
          this.#emitThread();
        }),
      ),
      Effect.tapCause((cause) =>
        Effect.sync(() => this.#log(`thread stream failed id=${threadId} ${cause}`)),
      ),
    );
    this.#threadFiber = this.#runtime.runFork(stream);
  }

  async #loadThreadSnapshot(threadId: ThreadId): Promise<void> {
    const startedAt = Date.now();
    if (this.#httpBaseUrl === null) throw new Error("T3 Code is not connected.");
    const url = new URL(
      `/api/orchestration/threads/${encodeURIComponent(threadId)}`,
      this.#httpBaseUrl,
    );
    const headers =
      this.#bearerToken === null ? {} : { authorization: `Bearer ${this.#bearerToken}` };
    const response = await globalThis.fetch(url, {
      headers: { ...headers, [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT },
    });
    if (!response.ok) {
      if (response.status === 401) {
        throw new T3AuthenticationError({
          reason:
            this.#bearerToken !== null && this.#bearerToken !== ""
              ? "invalid_credential"
              : "missing_credential",
          endpoint: this.#httpBaseUrl,
          serverLabel: this.#serverConfig?.environment.label ?? "T3 Code",
        });
      }
      if (response.status === 426) {
        const label = this.#serverConfig?.environment.label ?? "T3 Code";
        throw new ConnectionBlockedError({
          reason: "unsupported",
          detail: `This client is not compatible with T3 Code at ${label} (HTTP 426). Update T3 Code or the VS Code extension.`,
        });
      }
      throw new Error(`Could not load the T3 Code thread (HTTP ${response.status}).`);
    }
    const decode = decodeThreadSnapshotText;
    const snapshot = decode(await response.text());
    this.#projection = snapshot.projection;
    this.#activeThread = integrationThreadView(snapshot.projection);
    this.#activeThreadSequence = snapshot.snapshotSequence;
    this.#log(
      `thread HTTP complete in ${Date.now() - startedAt}ms id=${threadId} messages=${snapshot.projection.messages.length} sequence=${snapshot.snapshotSequence}`,
    );
    for (const resolve of this.#threadWaiters) resolve(this.#activeThread);
    this.#threadWaiters.clear();
    this.#emitThread();
  }

  get canPromoteQueuedMessages() {
    return canPromoteQueuedConversation(this.#projection);
  }
  get queuedMessages() {
    return queuedConversationMessages(this.#projection);
  }
  #queuedRun(messageId: MessageId) {
    return queuedRunForMessage(this.#projection, messageId);
  }
  #activeRun() {
    return activeConversationRun(this.#projection);
  }
  get nativeProjection() {
    return this.#projection;
  }

  #emitThread(): void {
    for (const listener of this.#listeners) listener(this.#activeThread);
  }

  #emitConnection(connected: boolean): void {
    for (const listener of this.#connectionListeners) listener(connected);
  }

  async #stopThreadSubscription(): Promise<void> {
    if (this.#threadFiber === null) return;
    await this.#runtime.runPromise(Fiber.interrupt(this.#threadFiber));
    this.#threadFiber = null;
  }

  async #closeConnection(): Promise<void> {
    await this.#stopThreadSubscription();
    await this.#stopVcsStatusSubscription();
    if (this.#closedFiber !== null) {
      await this.#runtime.runPromise(Fiber.interrupt(this.#closedFiber));
      this.#closedFiber = null;
    }
    if (this.#shellFiber !== null) {
      await this.#runtime.runPromise(Fiber.interrupt(this.#shellFiber));
      this.#shellFiber = null;
    }
    if (this.#scope !== null) {
      await this.#runtime.runPromise(Scope.close(this.#scope, Exit.void));
      this.#scope = null;
    }
    this.#session = null;
    this.#activeThread = null;
    this.#projection = null;
    this.#activeThreadSequence = null;
    this.#shell = null;
    this.#serverConfig = null;
    this.#serverCapabilities = UPSTREAM_SERVER_CAPABILITIES;
    this.#httpBaseUrl = null;
    this.#bearerToken = null;
    this.#connectionKey = "";
  }
}
