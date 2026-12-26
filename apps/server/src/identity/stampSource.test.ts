import { AuthSessionId, CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { IdentityUsername, PersonId, type SessionIdentityClaim } from "@t3tools/contracts/identity";
import { describe, expect, it } from "vite-plus/test";

import {
  buildIntegrationSourceRef,
  sourceRefFromOperateClaim,
  stampOrchestrationCommandSource,
} from "./stampSource.ts";

const claim: SessionIdentityClaim = {
  sessionId: AuthSessionId.make("00000000-0000-4000-8000-0000000000aa"),
  personId: PersonId.make("patroza"),
  username: IdentityUsername.make("patroza"),
  claimedAt: "2026-01-01T00:00:00.000Z",
  method: "typeahead",
};

const people = [
  {
    personId: "patroza",
    username: "patroza",
    name: "Patrick",
    discord: { id: "95218063095377920" },
    teams: { aadObjectId: "00000000-0000-4000-8000-000000000001", userId: "29:patrick" },
    github: { login: "patroza", id: "42661" },
    jira: { accountId: "jira-pat", email: "p@example.com" },
  },
] as const;

describe("sourceRefFromOperateClaim", () => {
  it("maps desktop deviceType to channel", () => {
    expect(sourceRefFromOperateClaim({ claim, clientDeviceType: "desktop" })).toEqual({
      channel: "desktop",
      personId: "patroza",
      username: "patroza",
    });
  });
});

describe("buildIntegrationSourceRef", () => {
  it("resolves github actor to map person", () => {
    const source = buildIntegrationSourceRef({
      people,
      channel: "github",
      platformId: "42661",
      displayName: "patroza",
      location: { owner: "pingdotgg", repo: "t3code", number: 1, kind: "pr" },
    });
    expect(source.channel).toBe("github");
    expect(source.personId).toBe("patroza");
    expect(source.username).toBe("patroza");
    expect(source.location?.number).toBe(1);
  });

  it("resolves discord snowflake", () => {
    const source = buildIntegrationSourceRef({
      people,
      channel: "discord",
      platformId: "95218063095377920",
      displayName: "patroza",
    });
    expect(source.personId).toBe("patroza");
    expect(source.channel).toBe("discord");
  });

  it.each(["00000000-0000-4000-8000-000000000001", "29:patrick"])(
    "resolves Teams actor %s to the canonical map person",
    (platformId) => {
      const source = buildIntegrationSourceRef({
        people,
        channel: "teams",
        platformId,
        displayName: "Untrusted display name",
      });
      expect(source).toMatchObject({
        channel: "teams",
        personId: "patroza",
        username: "patroza",
        actor: { platformId },
      });
    },
  );

  it.each(["", "unknown-id"])("does not resolve Teams actor %s by display name", (platformId) => {
    const source = buildIntegrationSourceRef({
      people,
      channel: "teams",
      platformId,
      displayName: "Patrick",
    });
    expect(source.channel).toBe("teams");
    expect(source.personId).toBeUndefined();
    expect(source.username).toBeUndefined();
  });

  it("leaves person unset when unmapped", () => {
    const source = buildIntegrationSourceRef({
      people,
      channel: "jira",
      platformId: "unknown-account",
      displayName: "Ghost",
    });
    expect(source.personId).toBeUndefined();
    expect(source.actor?.platformId).toBe("unknown-account");
  });
});

describe("stampOrchestrationCommandSource", () => {
  const baseCommand = {
    type: "message.dispatch" as const,
    commandId: CommandId.make("00000000-0000-4000-8000-0000000000bb"),
    threadId: ThreadId.make("00000000-0000-4000-8000-0000000000cc"),
    messageId: MessageId.make("message-1"),
    text: "hello",
    attachments: [],
    createdBy: "user" as const,
    creationSource: "web" as const,
    dispatchMode: { type: "start_immediately" as const },
  };

  it("stamps from claim for interactive clients", () => {
    const stamped = stampOrchestrationCommandSource({
      claim,
      clientDeviceType: "desktop",
      command: baseCommand,
    });
    expect(stamped.type).toBe("message.dispatch");
    if (stamped.type === "message.dispatch") {
      expect(stamped.source).toEqual({
        channel: "desktop",
        personId: "patroza",
        username: "patroza",
      });
    }
  });

  it("marks an answer by the session that sent it, whatever the client says", () => {
    const answer = {
      type: "runtime-request.respond",
      commandId: baseCommand.commandId,
      threadId: baseCommand.threadId,
      requestId: "ask-user:1",
      answers: { answer: "Release" },
      source: { channel: "web", username: "patroza" },
      sourceHint: { channel: "web" },
    } as unknown as Parameters<typeof stampOrchestrationCommandSource>[0]["command"];
    const sourceOf = (
      session: Omit<Parameters<typeof stampOrchestrationCommandSource>[0], "command">,
    ) => {
      const stamped = stampOrchestrationCommandSource({ ...session, command: answer });
      return stamped.type === "runtime-request.respond" ? stamped.source : "wrong command";
    };
    expect(sourceOf({ claim: null, clientDeviceType: "bot" })).toEqual({ channel: "bot" });
    // A script that claims to be the user's person is still a script.
    expect(sourceOf({ claim, clientDeviceType: "bot" })).toMatchObject({ channel: "bot" });
    expect(sourceOf({ claim, clientDeviceType: "mobile" })).toMatchObject({
      channel: "mobile",
      username: "patroza",
    });
    expect(sourceOf({ claim: null, clientDeviceType: "desktop" })).toBeUndefined();
  });

  it("drops client-authored sources instead of trusting them", () => {
    const forged = {
      channel: "discord" as const,
      personId: PersonId.make("someone-else"),
      username: IdentityUsername.make("someone-else"),
    };
    const dispatched = stampOrchestrationCommandSource({
      claim: null,
      clientDeviceType: "desktop",
      command: { ...baseCommand, source: forged },
    });
    expect(dispatched.type === "message.dispatch" && dispatched.source).toBeUndefined();
    const created = stampOrchestrationCommandSource({
      claim,
      command: {
        type: "thread.create",
        commandId: baseCommand.commandId,
        threadId: baseCommand.threadId,
        originSource: forged,
      } as unknown as Parameters<typeof stampOrchestrationCommandSource>[0]["command"],
    });
    expect(created.type === "thread.create" && created.originSource).toBeUndefined();
  });

  it("stamps Teams requesters on bot-dispatched messages", () => {
    const stamped = stampOrchestrationCommandSource({
      claim: null,
      clientDeviceType: "bot",
      people,
      command: {
        ...baseCommand,
        sourceHint: {
          channel: "teams",
          actor: { platformId: "29:patrick" },
          location: { threadId: "conversation" },
        },
      },
    });
    if (stamped.type !== "message.dispatch") throw new Error("Expected message dispatch");
    expect(stamped.source).toMatchObject({
      channel: "teams",
      personId: "patroza",
      username: "patroza",
      location: { threadId: "conversation" },
    });
    expect(stamped.sourceHint).toBeUndefined();
  });

  it("stamps from discord sourceHint for bot sessions", () => {
    const stamped = stampOrchestrationCommandSource({
      claim: null,
      clientDeviceType: "bot",
      people,
      command: {
        ...baseCommand,
        sourceHint: {
          channel: "discord",
          actor: {
            platformId: "95218063095377920",
            displayName: "patroza",
          },
          location: {
            guildId: "1083767712431480922",
            channelId: "1532311945326235829",
          },
        },
      },
    });
    if (stamped.type === "message.dispatch") {
      expect(stamped.source?.personId).toBe("patroza");
      expect(stamped.source?.channel).toBe("discord");
      expect(stamped.sourceHint).toBeUndefined();
      expect(stamped.source?.location?.guildId).toBe("1083767712431480922");
    }
  });
});
