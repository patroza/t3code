// oxlint-disable effecttsgo/node-builtin-import -- tests uses Node built-ins at the process boundary
import { it } from "@effect/vitest";
import { ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as ConfigProvider from "effect/ConfigProvider";
import { ThreadLinkStore, makeThreadLinkStore } from "../store/ThreadLinkStore.ts";
import { ProjectAliasStore, makeProjectAliasStore } from "../projectAliases.ts";
import { T3Session, type T3SessionService } from "../t3/T3Session.ts";
import { DiscordBotConfig } from "../config.ts";
import { findAlreadyPostedFinalChunkIds } from "../features/ResponseBridge.ts";
import { workingFields, idleFields, wakeUpFields } from "../features/BotResponseTransport.ts";
import { channelTopicOptsIntoInProgressStream } from "../presentation/attachments.ts";
import {
  makeTeamsResponseTransport,
  teamsMessageFields,
  teamsControlActivity,
  normalizeTeamsContent,
  graphMessage,
  type TeamsResponseActivity,
} from "./ResponseTransport.ts";
import { restoredTeamsSender } from "./responseReferences.ts";
import { ensureTeamsMirrorLink } from "../features/TeamsGroupChatObserver.ts";

const options = {
  clientId: "bot",
  clientSecret: "secret",
  tenantId: "tenant",
  teamId: "team",
  channelId: "channel",
  conversationId: "channel;messageid=root",
  rootMessageId: "root",
  assertActive: () => {},
  send: async () => ({ id: "sent" }),
  deleteMessage: async () => {},
};

describe("Teams response adapter", () => {
  let directory: string;
  beforeEach(() => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "teams-adapter-"));
  });
  afterEach(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
  it.effect("updates one labelled thread-info message as workspace setup progresses", () =>
    Effect.gen(function* () {
      const config = yield* DiscordBotConfig.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({
              T3_DISCORD_BOT_DATA_DIR: directory,
              T3_WEB_UI_BASE_URL: "https://omega.example",
            }),
          ),
        ),
      );
      const links = yield* makeThreadLinkStore(directory);
      yield* links.put({
        discordThreadId: options.conversationId,
        t3ThreadId: ThreadId.make("scanner-thread"),
        projectId: ProjectId.make("scanner"),
        channelId: "channel",
        guildId: "team",
        createdAt: "2026-10-15T10:00:00.000Z",
      });
      const send = vi
        .fn<(wire: TeamsResponseActivity) => Promise<{ id: string }>>()
        .mockResolvedValue({ id: "info" });
      const adapter = makeTeamsResponseTransport({ ...options, config, send });
      for (const workspace of [
        { workspaceStatus: "preparing" as const },
        { workspaceStatus: "preparing" as const, worktreePath: "/worktrees/scanner/task" },
        { worktreePath: "/worktrees/scanner/task" },
        { workspaceStatus: "failed" as const, worktreePath: "/worktrees/scanner/task" },
      ]) {
        yield* adapter
          .upsertThreadInfo({
            config,
            conversationId: options.conversationId,
            threadId: "scanner-thread",
            modelSelection: { instanceId: "grok", model: "grok-4.7" },
            ...workspace,
          })
          .pipe(
            Effect.provideService(ThreadLinkStore, links),
            Effect.provideService(ProjectAliasStore, makeProjectAliasStore([])),
            Effect.provideService(T3Session, {} as T3SessionService),
          );
      }
      expect(send).toHaveBeenCalledTimes(4);
      expect(send.mock.calls[0]?.[0].id).toBeUndefined();
      expect(send.mock.calls.slice(1).every(([activity]) => activity.id === "info")).toBe(true);
      expect(send.mock.calls[0]?.[0].text).toContain("Preparing workspace…");
      expect(send.mock.calls[0]?.[0].text).not.toContain("local (no worktree)");
      expect(send.mock.calls[1]?.[0].text).toContain("Worktree: `/worktrees/scanner/task`");
      expect(send.mock.calls[1]?.[0].text).toContain("Preparing workspace…");
      expect(send.mock.calls[2]?.[0].text).toContain("Worktree: `/worktrees/scanner/task`");
      expect(send.mock.calls[2]?.[0].text).not.toContain("Preparing workspace…");
      expect(send.mock.calls[3]?.[0].text).toContain("Workspace setup failed.");
      expect(send.mock.calls[0]?.[0].text).toContain(
        "[Open in Omegent](https://omega.example/?thread=scanner-thread)",
      );
      expect(send.mock.calls[0]?.[0].textFormat).toBe("extendedmarkdown");
    }),
  );
  it.effect("never posts a second thread-info card across restarts or failed edits", () =>
    Effect.gen(function* () {
      const config = yield* DiscordBotConfig.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({ T3_DISCORD_BOT_DATA_DIR: directory }),
          ),
        ),
      );
      yield* (yield* makeThreadLinkStore(directory)).put({
        discordThreadId: options.conversationId,
        t3ThreadId: ThreadId.make("scanner-thread"),
        projectId: ProjectId.make("scanner"),
        channelId: "channel",
        guildId: "team",
        createdAt: "2026-10-15T10:00:00.000Z",
      });
      const send = vi
        .fn<(wire: TeamsResponseActivity) => Promise<{ id: string }>>()
        .mockResolvedValue({ id: "info" });
      // Each gateway restart builds a fresh store and adapter from disk.
      const upsert = (worktreePath: string) =>
        Effect.gen(function* () {
          const links = yield* makeThreadLinkStore(directory);
          yield* makeTeamsResponseTransport({ ...options, config, send })
            .upsertThreadInfo({
              config,
              conversationId: options.conversationId,
              threadId: "scanner-thread",
              modelSelection: { instanceId: "grok", model: "grok-4.7" },
              worktreePath,
            })
            .pipe(
              Effect.provideService(ThreadLinkStore, links),
              Effect.provideService(ProjectAliasStore, makeProjectAliasStore([])),
              Effect.provideService(T3Session, {} as T3SessionService),
            );
          return yield* links.getByDiscordThreadId(options.conversationId);
        });

      yield* upsert("/worktrees/a");
      expect(send.mock.calls.map(([wire]) => wire.id)).toEqual([undefined]);

      yield* upsert("/worktrees/a");
      expect(send).toHaveBeenCalledTimes(1);

      yield* upsert("/worktrees/b");
      expect(send.mock.calls.map(([wire]) => wire.id)).toEqual([undefined, "info"]);

      send.mockRejectedValueOnce({ response: { status: 403 } });
      const afterFailure = yield* upsert("/worktrees/c");
      expect(send.mock.calls.map(([wire]) => wire.id)).toEqual([undefined, "info", "info"]);
      expect(afterFailure?.infoDiscordMessageId).toBe("info");

      // The stale fingerprint retries the same card instead of skipping the change.
      yield* upsert("/worktrees/c");
      expect(send.mock.calls.map(([wire]) => wire.id)).toEqual([undefined, "info", "info", "info"]);
      expect(send.mock.calls[3]?.[0].text).toContain("/worktrees/c");
    }),
  );
  it.effect("posts one thread-info card in a group-chat mirror thread across activations", () =>
    Effect.gen(function* () {
      const config = yield* DiscordBotConfig.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({ T3_DISCORD_BOT_DATA_DIR: directory }),
          ),
        ),
      );
      const links = yield* makeThreadLinkStore(directory);
      const sourceKey = "native/tenant/group/19:chat@thread.v2/week-2026-11-23";
      const t3ThreadId = ThreadId.make("weekly-thread");
      // The weekly link belongs to the Discord thread; the mirror thread has none of its own yet.
      yield* links.put({
        sourceKind: "teams",
        sourceThreadId: sourceKey,
        discordThreadId: "1400000000000000000",
        t3ThreadId,
        projectId: ProjectId.make("scanner"),
        channelId: "900",
        guildId: "",
        infoDiscordMessageId: "discord-marker",
        createdAt: "2026-11-23T10:00:00.000Z",
      });
      const send = vi
        .fn<(wire: TeamsResponseActivity) => Promise<{ id: string }>>()
        .mockResolvedValue({ id: "info" });
      const session = {
        fetchThreadDetail: () => Effect.succeed(null),
      } as unknown as T3SessionService;
      // A group-chat turn, then a mention in the mirror thread, each activate the bridge.
      for (let activation = 0; activation < 2; activation += 1) {
        yield* ensureTeamsMirrorLink({
          conversationId: options.conversationId,
          sourceKey,
          t3ThreadId,
        }).pipe(
          Effect.andThen(
            makeTeamsResponseTransport({ ...options, config, send }).upsertThreadInfo({
              config,
              conversationId: options.conversationId,
              threadId: t3ThreadId,
              modelSelection: { instanceId: "grok", model: "grok-4.7" },
            }),
          ),
          Effect.provideService(ThreadLinkStore, links),
          Effect.provideService(ProjectAliasStore, makeProjectAliasStore([])),
          Effect.provideService(T3Session, session),
        );
      }
      expect(send).toHaveBeenCalledTimes(1);
      expect(
        (yield* links.getByDiscordThreadId(options.conversationId))?.infoDiscordMessageId,
      ).toBe("info");
      // The Discord marker id on the weekly link is untouched.
      expect((yield* links.getBySourceThread("teams", sourceKey))?.infoDiscordMessageId).toBe(
        "discord-marker",
      );
    }),
  );
  it("sends restored edits with the same bot envelope as creates", async () => {
    const createActivity = vi.fn(async () => ({ id: "created" }));
    const updateActivity = vi.fn(async () => ({}));
    const send = restoredTeamsSender({
      conversations: { createActivity, updateActivity },
      conversationId: options.conversationId,
      botId: "28:bot",
    });
    const envelope = {
      from: { id: "28:bot", role: "bot" },
      conversation: { id: options.conversationId },
    };
    expect(await send({ ...teamsMessageFields({ content: "info" }), id: "info" })).toEqual({
      id: "info",
    });
    expect(updateActivity).toHaveBeenCalledWith(
      options.conversationId,
      "info",
      expect.objectContaining(envelope),
    );
    await send(teamsMessageFields({ content: "info" }));
    expect(createActivity).toHaveBeenCalledWith(
      options.conversationId,
      expect.objectContaining(envelope),
    );
  });
  it.effect("refuses direct sends to passive group chat conversation ids", () =>
    Effect.gen(function* () {
      const config = yield* DiscordBotConfig.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({ T3_DISCORD_BOT_DATA_DIR: directory }),
          ),
        ),
      );
      const createActivity = vi.fn(async () => ({ id: "created" }));
      const updateActivity = vi.fn(async () => ({}));
      const rawSend = vi.fn(async () => ({ id: "sent" }));
      for (const passiveConversationId of [
        "19:customer@thread.v2",
        "teams-group:native/t/group/19:customer@thread.v2/week-2026-11-30",
      ]) {
        const sender = restoredTeamsSender({
          conversations: { createActivity, updateActivity },
          conversationId: passiveConversationId,
          botId: "28:bot",
        });
        yield* Effect.promise(async () => {
          await expect(sender(teamsMessageFields({ content: "leak" }))).rejects.toThrow(
            "passive group chat",
          );
        });
        const transport = makeTeamsResponseTransport({
          ...options,
          conversationId: passiveConversationId,
          config,
          send: rawSend,
        });
        const error = yield* transport
          .createMessage(passiveConversationId, idleFields("leak"))
          .pipe(Effect.flip);
        expect(String(error.cause)).toContain("passive group chat");
      }
      expect(createActivity).not.toHaveBeenCalled();
      expect(updateActivity).not.toHaveBeenCalled();
      expect(rawSend).not.toHaveBeenCalled();
    }),
  );
  it("adopts an accepted final after a send timeout with Graph's HTML body", () => {
    const final = "**It’s 19:50.**\n\n[Open in T3 Code](https://example.com/?thread=t)";
    const remote = graphMessage({
      id: "landed",
      from: { application: { id: "bot" } },
      body: {
        content:
          '<p><strong>It’s 19:50.</strong></p><p><a href="https://example.com/?thread=t">Open in T3 Code</a></p>',
      },
    });
    expect(
      findAlreadyPostedFinalChunkIds({
        recentMessages: [{ id: remote.id, authorId: remote.author!.id, content: remote.content }],
        botUserId: "bot",
        finalChunks: [final],
        normalizeContent: normalizeTeamsContent,
      }),
    ).toEqual(["landed"]);
  });
  it("recovers an accepted native table from Graph HTML after a timeout", () => {
    const final = "Build report\n\n| Item | Status |\n| --- | --- |\n| **Build** | Ready |";
    const remote = graphMessage({
      id: "landed",
      from: { application: { id: "bot" } },
      body: {
        content:
          "<p>Build report</p><table><tr><th>Item</th><th>Status</th></tr><tr><td><strong>Build</strong></td><td>Ready</td></tr></table>",
      },
    });
    expect(
      findAlreadyPostedFinalChunkIds({
        recentMessages: [{ id: remote.id, authorId: remote.author!.id, content: remote.content }],
        botUserId: "bot",
        finalChunks: [final],
        normalizeContent: normalizeTeamsContent,
      }),
    ).toEqual(["landed"]);
  });
  it("preserves native Markdown tables in replies and progress messages", () => {
    const content = "| Item | Status |\n| --- | --- |\n| Build | Ready |";
    for (const fields of [idleFields(content), workingFields(content, "thread")]) {
      expect(teamsMessageFields(fields)).toMatchObject({
        text: content,
        textFormat: "extendedmarkdown",
      });
    }
  });
  it("keeps working text free of cards and posts Stop as its own activity", () => {
    const working = teamsMessageFields(workingFields("Working…", "thread"));
    expect(working.text).toBe("Working…");
    expect(working.textFormat).toBe("extendedmarkdown");
    expect(working.attachments).toEqual([]);
    expect(teamsControlActivity(workingFields("Working…", "thread"))).toMatchObject({
      text: "",
      attachments: [
        {
          content: {
            body: [],
            actions: [{ data: { action: "omegent", command: "stop", threadId: "thread" } }],
          },
        },
      ],
    });
    expect(teamsControlActivity(idleFields("19:50"))).toBeNull();
  });
  it.effect("uploads a channel document with extended Markdown text and SharePoint controls", () =>
    Effect.gen(function* () {
      const config = yield* DiscordBotConfig.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({ T3_DISCORD_BOT_DATA_DIR: directory }),
          ),
        ),
      );
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(Response.json({ access_token: "token", expires_in: 3600 }))
        .mockResolvedValueOnce(
          Response.json({
            id: "file",
            name: "stored-report.csv",
            webUrl: "https://omega.sharepoint.com/sites/Omega/report.csv",
          }),
        );
      const send = vi
        .fn<(wire: TeamsResponseActivity) => Promise<{ id: string }>>()
        .mockResolvedValue({ id: "sent" });
      const adapter = makeTeamsResponseTransport({
        ...options,
        config,
        fetch,
        send,
        fileDestination: {
          driveId: "drive",
          folderId: "folder",
          siteUrl: "https://omega.sharepoint.com/sites/Omega",
        },
      });
      const message = yield* adapter.createMessageWithFiles(
        options.conversationId,
        "Here is the report.",
        [{ name: "report.csv", mimeType: "text/csv", data: new Uint8Array([65, 66]) }],
      );
      expect(message.id).toBe("sent");
      expect((yield* adapter.getMessage(options.conversationId, message.id)).content).toBe(
        "Here is the report.",
      );
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]?.[0].text).toBe("Here is the report.");
      expect(send.mock.calls[0]?.[0].textFormat).toBe("extendedmarkdown");
      expect(send.mock.calls[0]?.[0].attachments?.[0]?.content).toMatchObject({
        body: [],
        actions: [
          {
            type: "Action.OpenUrl",
            title: "report.csv",
            url: "https://omega.sharepoint.com/sites/Omega/report.csv",
          },
        ],
      });
      expect(fetch.mock.calls[1]?.[1]?.method).toBe("PUT");
    }),
  );
  it.effect("keeps progress-history files opt-in for each Teams channel", () =>
    Effect.gen(function* () {
      const config = yield* DiscordBotConfig.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({ T3_DISCORD_BOT_DATA_DIR: directory }),
          ),
        ),
      );
      const ordinary = makeTeamsResponseTransport({ ...options, config });
      const described = makeTeamsResponseTransport({
        ...options,
        config,
        getChannelTopic: async () => "omegent-link-t3code omegent-ips",
      });
      expect((yield* described.getChannel(options.conversationId)).topic).toBe(
        "omegent-link-t3code omegent-ips",
      );

      const optedIn = makeTeamsResponseTransport({
        ...options,
        config,
        includeProgressHistory: true,
      });
      expect(
        channelTopicOptsIntoInProgressStream(
          (yield* ordinary.getChannel(options.conversationId)).topic,
        ),
      ).toBe(false);
      expect(
        channelTopicOptsIntoInProgressStream(
          (yield* optedIn.getChannel(options.conversationId)).topic,
        ),
      ).toBe(true);
    }),
  );
  it.live("repairs idless rows and adopts a sent reply before editing it in place", () =>
    Effect.gen(function* () {
      const config = yield* DiscordBotConfig.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({ T3_DISCORD_BOT_DATA_DIR: directory }),
          ),
        ),
      );
      const first = makeTeamsResponseTransport({ ...options, config });
      yield* first.createMessage(options.conversationId, { content: "previous answer" });
      const ledgerDir = NodePath.join(directory, "teams-response-ledger");
      const ledgerPath = NodePath.join(ledgerDir, NodeFS.readdirSync(ledgerDir)[0]!);
      NodeFS.writeFileSync(
        ledgerPath,
        JSON.stringify([
          { id: "sent", content: "previous answer", author: { id: "bot" } },
          { content: "Working..", author: { id: "bot" }, timestamp: "2026-10-11T21:08:39Z" },
        ]),
      );
      const remoteId = "1791752939872";
      const now = yield* DateTime.now;
      const deleteMessage = vi.fn(async () => {});
      const send = vi.fn<(wire: TeamsResponseActivity) => Promise<{ id?: string }>>(async (wire) =>
        wire.attachments?.length ? { id: "control-1" } : {},
      );
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(Response.json({ access_token: "token", expires_in: 3600 }))
        .mockResolvedValueOnce(
          Response.json({
            value: [
              {
                id: remoteId,
                from: { application: { id: "bot" } },
                createdDateTime: DateTime.formatIso(now),
                body: { content: '<p>Working…</p><attachment id="card"></attachment>' },
                attachments: [
                  {
                    contentType: "application/vnd.microsoft.card.adaptive",
                    content: JSON.stringify({
                      body: [],
                    }),
                  },
                ],
              },
            ],
          }),
        );
      const adapter = makeTeamsResponseTransport({
        ...options,
        config,
        send,
        fetch,
        deleteMessage,
      });
      const working = yield* adapter.createMessage(
        options.conversationId,
        workingFields("Working…", "thread"),
      );
      expect(working.id).toBe(remoteId);
      yield* adapter.updateMessage(
        options.conversationId,
        working.id,
        workingFields("Checking…", "thread"),
      );
      const final = yield* adapter.updateMessage(
        options.conversationId,
        working.id,
        idleFields("It’s 21:08 UTC."),
      );
      expect(final.id).toBe(remoteId);
      expect(send.mock.calls.map(([wire]) => wire.id)).toEqual([
        undefined,
        undefined,
        remoteId,
        remoteId,
      ]);
      expect(send.mock.calls[0]?.[0].attachments).toEqual([]);
      expect(send.mock.calls[1]?.[0]).toMatchObject({
        text: "",
        attachments: [{ content: { body: [], actions: [{ title: "Stop" }] } }],
      });
      expect(send.mock.calls[2]?.[0]).toMatchObject({
        id: remoteId,
        text: "Checking…",
        attachments: [],
      });
      expect(send.mock.calls[3]?.[0].attachments).toEqual([]);
      expect(deleteMessage).toHaveBeenCalledTimes(1);
      expect(deleteMessage).toHaveBeenCalledWith("control-1");
      const rows = JSON.parse(NodeFS.readFileSync(ledgerPath, "utf8")) as Array<{
        id: string;
        content: string;
        controlId?: string;
      }>;
      expect(rows.map((row) => row.id).sort()).toEqual([remoteId, "sent"].sort());
      expect(rows.find((row) => row.id === remoteId)?.content).toBe("It’s 21:08 UTC.");
      expect(rows.find((row) => row.id === remoteId)?.controlId).toBeUndefined();
      expect(
        NodeFS.readdirSync(ledgerDir).filter((name) => name.includes(".invalid-")).length,
      ).toBe(1);
      const restored = makeTeamsResponseTransport({ ...options, config, send, fetch });
      expect((yield* restored.getMessage(options.conversationId, remoteId)).content).toBe(
        "It’s 21:08 UTC.",
      );
    }),
  );
  it.effect("reads the newest replies across pages and preserves creation order when editing", () =>
    Effect.gen(function* () {
      const config = yield* DiscordBotConfig.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({ T3_DISCORD_BOT_DATA_DIR: directory }),
          ),
        ),
      );
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(Response.json({ access_token: "token", expires_in: 3600 }))
        .mockResolvedValueOnce(
          Response.json({
            value: [
              {
                id: "sent",
                createdDateTime: "2026-10-11T17:00:00Z",
                body: { content: "Working…" },
                from: { application: { id: "bot" } },
              },
            ],
            "@odata.nextLink":
              "https://graph.microsoft.com/v1.0/teams/team/channels/channel/messages/root/replies?$skiptoken=next",
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            value: [
              {
                id: "human",
                createdDateTime: "2026-10-11T17:01:00Z",
                body: { content: "followup" },
                from: { user: { id: "person" } },
              },
              {
                id: "stop-card",
                createdDateTime: "2026-10-11T17:02:00Z",
                body: { content: "" },
                from: { application: { id: "bot" } },
                attachments: [
                  {
                    contentType: "application/vnd.microsoft.card.adaptive",
                    content: JSON.stringify({
                      type: "AdaptiveCard",
                      version: "1.4",
                      body: [],
                      actions: [{ type: "Action.Execute", title: "Stop" }],
                    }),
                  },
                ],
              },
            ],
          }),
        );
      const adapter = makeTeamsResponseTransport({
        ...options,
        config,
        fetch,
        send: async (wire) => ({ id: wire.attachments?.length ? "control" : (wire.id ?? "sent") }),
      });
      yield* adapter.updateMessage(
        options.conversationId,
        "sent",
        workingFields("Working…", "thread"),
      );
      const history = yield* adapter.listMessages(options.conversationId, { limit: 25 });
      expect(history.map((message) => message.id)).toEqual(["human", "sent"]);
      expect(history[1]?.timestamp).toBe("2026-10-11T17:00:00Z");
    }),
  );
  it.effect("retains personal-chat replies and incoming messages across adapter recreation", () =>
    Effect.gen(function* () {
      const config = yield* DiscordBotConfig.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({ T3_DISCORD_BOT_DATA_DIR: directory }),
          ),
        ),
      );
      const fetch = vi.fn<typeof globalThis.fetch>();
      const first = makeTeamsResponseTransport({
        ...options,
        config,
        teamId: "",
        channelId: "",
        fetch,
      });
      yield* first.createMessage(options.conversationId, { content: "answer" });
      const restored = makeTeamsResponseTransport({
        ...options,
        config,
        teamId: "",
        channelId: "",
        fetch,
        incomingMessage: {
          id: "human",
          content: "followup",
          timestamp: "2099-01-01T00:00:00Z",
          author: { id: "person" },
        },
      });
      yield* first.updateMessage(options.conversationId, "sent", { content: "updated answer" });
      const history = yield* restored.listMessages(options.conversationId, { limit: 25 });
      expect(history.map((message) => message.id)).toEqual(["human", "sent"]);
      expect(history[1]?.content).toBe("updated answer");
      expect(fetch).not.toHaveBeenCalled();
    }),
  );
  it.effect(
    "deletes the Stop card with its working text and replaces it when the action changes",
    () =>
      Effect.gen(function* () {
        const config = yield* DiscordBotConfig.pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnvRecord({ T3_DISCORD_BOT_DATA_DIR: directory }),
            ),
          ),
        );
        let texts = 0;
        let controls = 0;
        const send = vi.fn(async (wire: TeamsResponseActivity) => {
          if (wire.id) return { id: wire.id };
          if (wire.attachments?.length) return { id: `control-${++controls}` };
          return { id: `text-${++texts}` };
        });
        const deleteMessage = vi.fn(async (_messageId: string) => {});
        const adapter = makeTeamsResponseTransport({
          ...options,
          config,
          send,
          deleteMessage,
          teamId: "",
          channelId: "",
        });
        const working = yield* adapter.createMessage(
          options.conversationId,
          workingFields("Working…", "thread"),
        );
        yield* adapter.updateMessage(
          options.conversationId,
          working.id,
          workingFields("Checking…", "thread"),
        );
        expect(send.mock.calls.filter(([wire]) => wire.attachments?.length)).toHaveLength(1);
        const woken = yield* adapter.updateMessage(
          options.conversationId,
          working.id,
          wakeUpFields("Still going", "thread"),
        );
        expect(woken.id).toBe(working.id);
        expect(send.mock.calls.at(-1)?.[0]).toMatchObject({
          id: "control-1",
          text: "",
          attachments: [{ content: { actions: [{ title: "Continue" }] } }],
        });
        yield* adapter.deleteMessage(options.conversationId, working.id);
        expect(deleteMessage.mock.calls.map(([id]) => id)).toEqual(["control-1", working.id]);
      }),
  );
  it.effect("keeps the Stop card when another adapter updates the working text", () =>
    Effect.gen(function* () {
      const config = yield* DiscordBotConfig.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({ T3_DISCORD_BOT_DATA_DIR: directory }),
          ),
        ),
      );
      let texts = 0;
      let controls = 0;
      const sendFor = () =>
        vi.fn(async (wire: TeamsResponseActivity) => {
          if (wire.id) return { id: wire.id };
          if (wire.attachments?.length) return { id: `control-${++controls}` };
          return { id: `text-${++texts}` };
        });
      const sendA = sendFor();
      const deleteA = vi.fn(async (_messageId: string) => {});
      const personal = { teamId: "", channelId: "" };
      const adapterA = makeTeamsResponseTransport({
        ...options,
        ...personal,
        config,
        send: sendA,
        deleteMessage: deleteA,
      });
      const sendB = sendFor();
      const deleteB = vi.fn(async (_messageId: string) => {});
      const adapterB = makeTeamsResponseTransport({
        ...options,
        ...personal,
        config,
        send: sendB,
        deleteMessage: deleteB,
      });
      const working = yield* adapterB.createMessage(
        options.conversationId,
        workingFields("Working…", "thread"),
      );
      yield* adapterA.updateMessage(
        options.conversationId,
        working.id,
        workingFields("Checking…", "thread"),
      );
      expect(sendA.mock.calls).toHaveLength(1);
      expect(sendA.mock.calls[0]?.[0]).toMatchObject({
        id: working.id,
        attachments: [],
      });
      expect(sendA.mock.calls[0]?.[0].text).toContain("Checking");
      expect(deleteA).not.toHaveBeenCalled();
      expect(controls).toBe(1);
      const ledgerDir = NodePath.join(directory, "teams-response-ledger");
      const ledgerFile = NodeFS.readdirSync(ledgerDir).find((name) => name.endsWith(".json"));
      const rows = JSON.parse(
        NodeFS.readFileSync(NodePath.join(ledgerDir, ledgerFile ?? ""), "utf8"),
      ) as Array<{ id: string; controlId?: string }>;
      expect(rows.find((row) => row.id === working.id)?.controlId).toBe("control-1");
    }),
  );
  it.effect("replaces a missing Stop card with one new card", () =>
    Effect.gen(function* () {
      const config = yield* DiscordBotConfig.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({ T3_DISCORD_BOT_DATA_DIR: directory }),
          ),
        ),
      );
      let texts = 0;
      let controls = 0;
      const order: Array<string> = [];
      const send = vi.fn(async (wire: TeamsResponseActivity) => {
        order.push(`send:${wire.id ?? "new"}:${wire.attachments?.length ? "card" : "text"}`);
        if (wire.id?.startsWith("control-")) {
          throw { statusCode: 404 };
        }
        if (wire.id) return { id: wire.id };
        if (wire.attachments?.length) return { id: `control-${++controls}` };
        return { id: `text-${++texts}` };
      });
      const deleteMessage = vi.fn(async (messageId: string) => {
        order.push(`delete:${messageId}`);
      });
      const adapter = makeTeamsResponseTransport({
        ...options,
        config,
        send,
        deleteMessage,
        teamId: "",
        channelId: "",
      });
      const working = yield* adapter.createMessage(
        options.conversationId,
        workingFields("Working…", "thread"),
      );
      yield* adapter.updateMessage(
        options.conversationId,
        working.id,
        wakeUpFields("Still going", "thread"),
      );
      expect(order).toEqual([
        "send:new:text",
        "send:new:card",
        `send:${working.id}:text`,
        "send:control-1:card",
        "delete:control-1",
        "send:new:card",
      ]);
      expect(controls).toBe(2);
      expect(deleteMessage).toHaveBeenCalledTimes(1);
    }),
  );
  it.effect("fails closed when the binding is revoked before a send", () =>
    Effect.gen(function* () {
      const config = yield* DiscordBotConfig.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({ T3_DISCORD_BOT_DATA_DIR: directory }),
          ),
        ),
      );
      const send = vi.fn(options.send);
      const adapter = makeTeamsResponseTransport({
        ...options,
        config,
        send,
        assertActive: () => {
          throw new Error("revoked");
        },
      });
      const result = yield* adapter
        .createMessage(options.conversationId, { content: "answer" })
        .pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      expect(send).not.toHaveBeenCalled();
    }),
  );
});
