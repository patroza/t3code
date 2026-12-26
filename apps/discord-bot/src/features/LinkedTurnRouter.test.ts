// oxlint-disable effecttsgo/node-builtin-import -- tests uses Node built-ins at the process boundary; fork integration code written against the earlier Effect diagnostics
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ClientSourceHint } from "@t3tools/contracts/identity";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import { preferredModelSelection, DiscordBotConfig } from "../config.ts";
import { makeProjectAliasStore, ProjectAliasStore } from "../projectAliases.ts";
import { makeThreadLinkStore, ThreadLinkStore } from "../store/ThreadLinkStore.ts";
import { T3Session, type T3SessionService } from "../t3/T3Session.ts";
import { startOrContinueT3Turn } from "./LinkedTurnRouter.ts";

describe("Teams linked turn attribution", () => {
  it.effect("forwards the starter on launch and each later requester on continuation", () =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "teams-attribution-"))),
        (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
      );
      const config = yield* DiscordBotConfig.pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
      );
      const launchedModels: Array<
        Parameters<T3SessionService["startTurnWithWorktree"]>[0]["modelSelection"]
      > = [];
      const launchedWorkspaces: Array<
        Pick<
          Parameters<T3SessionService["startTurnWithWorktree"]>[0],
          "local" | "baseBranch" | "startFromOrigin"
        >
      > = [];
      const dispatched: Array<ClientSourceHint | undefined> = [];
      const selections: Array<Parameters<T3SessionService["resolveModelSelection"]>[0]> = [];
      const threadId = ThreadId.make("thread:teams-attribution");
      let liveProjectId = ProjectId.make("project:teams");
      const session = {
        findProjectByWorkspaceRoot: () =>
          Effect.succeed({
            id: ProjectId.make("project:teams"),
            workspaceRoot: "/workspace/omega",
            defaultModelSelection: {
              instanceId: ProviderInstanceId.make("grok"),
              model: "grok-4.7",
            },
          }),
        resolveModelSelection: (input: Parameters<T3SessionService["resolveModelSelection"]>[0]) =>
          Effect.sync(() => {
            selections.push(input);
            return preferredModelSelection({
              config,
              projectDefault: input.project?.defaultModelSelection ?? null,
              providers: [
                {
                  instanceId: ProviderInstanceId.make("grok"),
                  driver: "grok",
                  enabled: true,
                  installed: true,
                  models: [{ slug: "grok-4.7", name: "Grok" }],
                },
                {
                  instanceId: ProviderInstanceId.make("codex"),
                  driver: "codex",
                  enabled: true,
                  installed: true,
                  models: [{ slug: "gpt-6-astra", name: "Astra" }],
                },
              ],
              ...(input.overrideModel === undefined ? {} : { overrideModel: input.overrideModel }),
              ...(input.overrideInstanceId === undefined
                ? {}
                : { overrideInstanceId: input.overrideInstanceId }),
            })!;
          }),
        fetchThreadDetail: () => Effect.succeed({ thread: { projectId: liveProjectId } }),
        serverConfig: () =>
          Effect.succeed({
            settings: DEFAULT_SERVER_SETTINGS,
            newProjectsRoot: "/projects",
          }),
        shell: () => Effect.succeed({ threads: [] }),
        startTurnWithWorktree: (input: Parameters<T3SessionService["startTurnWithWorktree"]>[0]) =>
          Effect.sync(() => {
            dispatched.push(input.sourceHint);
            launchedModels.push(input.modelSelection);
            launchedWorkspaces.push({
              local: input.local,
              ...(input.baseBranch === undefined ? {} : { baseBranch: input.baseBranch }),
              ...(input.startFromOrigin === undefined
                ? {}
                : { startFromOrigin: input.startFromOrigin }),
            });
            return { threadId, messageId: "message:first" };
          }),
        startTurn: (input: Parameters<T3SessionService["startTurn"]>[0]) =>
          Effect.sync(() => {
            dispatched.push(input.sourceHint);
            return { messageId: "message:second" };
          }),
      } as unknown as T3SessionService;
      const links = yield* makeThreadLinkStore(directory);
      const input = {
        source: {
          sourceKind: "teams" as const,
          sourceThreadId: "native/tenant/team/channel/root",
        },
        externalConversationId: "root",
        externalParentId: "team/channel",
        externalTenantId: "tenant",
        projectShortName: "omega",
        channelTopic: "omegent-default-model-grok-4.7 omegent-fast-mode",
        prompt: "Investigate",
        promptContext: { kind: "raw" as const, value: "Investigate" },
        flags: {},
        stickyModelOnContinue: true,
      };
      const dispatch = (platformId: string) =>
        startOrContinueT3Turn(config, {
          ...input,
          sourceActor: { platformId },
        }).pipe(
          Effect.provideService(
            ProjectAliasStore,
            makeProjectAliasStore([{ shortName: "omega", workspaceRoot: "/workspace/omega" }]),
          ),
          Effect.provideService(ThreadLinkStore, links),
          Effect.provideService(T3Session, session),
        );
      expect((yield* dispatch("starter-aad-id")).isNew).toBe(true);
      const newThread = yield* startOrContinueT3Turn(config, {
        ...input,
        source: { sourceKind: "teams", sourceThreadId: "another-root" },
        externalConversationId: "another-root",
        channelTopic: "",
      }).pipe(
        Effect.provideService(
          ProjectAliasStore,
          makeProjectAliasStore([{ shortName: "omega", workspaceRoot: "/workspace/omega" }]),
        ),
        Effect.provideService(ThreadLinkStore, links),
        Effect.provideService(T3Session, session),
      );
      expect(newThread.isNew).toBe(true);
      expect(launchedModels).toEqual([
        { instanceId: "grok", model: "grok-4.7" },
        { instanceId: "grok", model: "grok-4.7" },
      ]);
      expect(launchedWorkspaces).toEqual([
        { local: true, startFromOrigin: false },
        { local: true, startFromOrigin: false },
      ]);

      expect((yield* dispatch("second-aad-id")).isNew).toBe(false);
      liveProjectId = ProjectId.make("project:other");
      expect((yield* Effect.result(dispatch("third-aad-id")))._tag).toBe("Failure");
      liveProjectId = ProjectId.make("project:teams");
      const linked = yield* links.getBySourceThread("teams", input.source.sourceThreadId);
      yield* links.put({ ...linked!, projectId: ProjectId.make("project:other") });
      const retarget = yield* Effect.result(dispatch("third-aad-id"));
      expect(retarget._tag).toBe("Failure");
      expect(selections).toHaveLength(2); // Description defaults apply on launch, never a sticky continue.
      expect(selections[0]).toMatchObject({ overrideModel: "grok-4.7", fastMode: true });
      expect(selections[1]).not.toHaveProperty("overrideModel");
      expect(dispatched.filter((hint) => hint?.location?.threadId === "root")).toEqual([
        {
          channel: "teams",
          actor: { platformId: "starter-aad-id" },
          location: { guildId: "tenant", channelId: "team/channel", threadId: "root" },
        },
        {
          channel: "teams",
          actor: { platformId: "second-aad-id" },
          location: { guildId: "tenant", channelId: "team/channel", threadId: "root" },
        },
      ]);
    }).pipe(Effect.scoped),
  );
});
