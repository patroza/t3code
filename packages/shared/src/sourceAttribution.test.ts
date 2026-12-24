import { describe, expect, it } from "vite-plus/test";

import { IdentityUsername, PersonId } from "@t3tools/contracts/identity";

import { parseIdentityMapDocument } from "./identityMap.ts";
import {
  buildSourceRefFromClaim,
  enrichThreadAttribution,
  mergeParticipantSummaries,
  nextOriginSource,
  originParticipantSummary,
  parseDiscordConversationActor,
  resolveSourceChannel,
  sourceChannelFromDeviceType,
  sourceRefForMcpClaim,
  withMappedPerson,
} from "./sourceAttribution.ts";

describe("sourceChannelFromDeviceType", () => {
  it("maps known device types", () => {
    expect(sourceChannelFromDeviceType("desktop")).toBe("desktop");
    expect(sourceChannelFromDeviceType("mobile")).toBe("mobile");
    expect(sourceChannelFromDeviceType("tablet")).toBe("mobile");
    expect(sourceChannelFromDeviceType("bot")).toBe("bot");
    expect(sourceChannelFromDeviceType("unknown")).toBe("unknown");
    expect(sourceChannelFromDeviceType(undefined)).toBe("unknown");
  });
});

describe("resolveSourceChannel", () => {
  it("accepts the VS Code integration channel hint", () => {
    expect(resolveSourceChannel({ deviceType: "desktop", channelHint: "vscode" })).toBe("vscode");
  });

  it("prefers explicit channel hints", () => {
    expect(resolveSourceChannel({ deviceType: "desktop", channelHint: "discord" })).toBe("discord");
  });

  it("falls back to device type", () => {
    expect(resolveSourceChannel({ deviceType: "mobile" })).toBe("mobile");
  });
});

describe("buildSourceRefFromClaim", () => {
  it("stamps person fields from claim", () => {
    expect(
      buildSourceRefFromClaim({
        personId: "patroza",
        username: "patroza",
        channel: "desktop",
      }),
    ).toEqual({
      channel: "desktop",
      personId: "patroza",
      username: "patroza",
    });
  });
});

describe("nextOriginSource", () => {
  it("sets origin from first user source only", () => {
    const first = buildSourceRefFromClaim({
      personId: "patroza",
      username: "patroza",
      channel: "web",
    });
    const second = buildSourceRefFromClaim({
      personId: "julius",
      username: "julius",
      channel: "desktop",
    });
    expect(nextOriginSource({ current: null, messageSource: first, role: "user" })).toEqual(first);
    expect(nextOriginSource({ current: first, messageSource: second, role: "user" })).toEqual(
      first,
    );
    expect(nextOriginSource({ current: null, messageSource: first, role: "assistant" })).toBeNull();
  });
});

describe("parseDiscordConversationActor", () => {
  it("reads req: snowflake@handle from the Discord overlay", () => {
    expect(
      parseDiscordConversationActor("req: 147977704522645504@enricopolanski\npr: name=x uid=1"),
    ).toEqual({ platformId: "147977704522645504", displayName: "enricopolanski" });
  });
});

describe("withMappedPerson", () => {
  const people = parseIdentityMapDocument({
    people: {
      "147977704522645504": {
        username: "enricopolanski",
        name: "Enrico Polanski",
        teamsAadObjectId: "00000000-0000-4000-8000-000000000001",
      },
    },
  });

  it("fills personId from a Discord snowflake actor on a channel-only stamp", () => {
    const stamped = withMappedPerson(
      {
        channel: "discord",
        actor: { platformId: "147977704522645504", displayName: "enricopolanski" },
      },
      people,
    );
    expect(stamped.personId).toBe("enricopolanski");
    expect(stamped.username).toBe("enricopolanski");
  });

  it("leaves unmapped Discord actors without a person", () => {
    const stamped = withMappedPerson(
      { channel: "discord", actor: { platformId: "1", displayName: "stranger" } },
      people,
    );
    expect(stamped.personId).toBeUndefined();
  });
});

describe("enrichThreadAttribution", () => {
  const people = parseIdentityMapDocument({
    people: {
      "147977704522645504": {
        username: "enricopolanski",
        name: "Enrico Polanski",
        teamsAadObjectId: "00000000-0000-4000-8000-000000000001",
      },
    },
  });

  it("resolves an existing Teams origin and message through the current map", () => {
    const enriched = enrichThreadAttribution({
      originSource: {
        channel: "teams",
        actor: { platformId: "00000000-0000-4000-8000-000000000001" },
      },
      participantSummaries: [],
      createdAt: "2026-09-18T00:00:00.000Z",
      people,
    });
    expect(enriched.originSource?.personId).toBe("enricopolanski");
    expect(enriched.participantSummaries[0]?.firstChannel).toBe("teams");
  });

  it("does not claim a Teams origin from an unverified display name", () => {
    const enriched = enrichThreadAttribution({
      originSource: { channel: "teams", actor: { displayName: "enricopolanski" } },
      participantSummaries: [],
      createdAt: "2026-09-18T00:00:00.000Z",
      people,
    });
    expect(enriched.originSource?.personId).toBeUndefined();
    expect(enriched.participantSummaries).toEqual([]);
  });

  it("attributes a Discord-origin thread that stored actor.platformId without personId", () => {
    const enriched = enrichThreadAttribution({
      originSource: {
        channel: "discord",
        actor: { platformId: "147977704522645504", displayName: "enricopolanski" },
      },
      participantSummaries: [],
      createdAt: "2026-09-18T00:00:00.000Z",
      people,
    });
    expect(enriched.originSource?.personId).toBe("enricopolanski");
    expect(enriched.participantSummaries[0]?.personId).toBe("enricopolanski");
    expect(enriched.participantSummaries[0]?.firstChannel).toBe("discord");
  });

  it("recovers origin from the Discord overlay when the bootstrap message has no SourceRef", () => {
    const enriched = enrichThreadAttribution({
      originSource: null,
      messages: [
        {
          role: "user",
          createdAt: "2026-09-25T09:18:14.418Z",
          text: `## Discord conversation context
req: 147977704522645504@enricopolanski
pr: name=enricopolanski uid=147977704522645504 g=1 c=2 m=3 title=Discord

## User request
Announce it once.`,
        },
      ],
      createdAt: "2026-09-25T09:18:14.418Z",
      people,
    });
    expect(enriched.originSource?.personId).toBe("enricopolanski");
    expect(enriched.participantSummaries[0]?.personId).toBe("enricopolanski");
  });

  it("recovers origin from the first user message when the thread row has none", () => {
    const enriched = enrichThreadAttribution({
      originSource: null,
      messages: [
        {
          role: "user",
          createdAt: "2026-09-18T00:00:00.000Z",
          source: {
            channel: "discord",
            actor: { platformId: "147977704522645504" },
          },
        },
      ],
      createdAt: "2026-09-18T00:00:00.000Z",
      people,
    });
    expect(enriched.originSource?.personId).toBe("enricopolanski");
  });
});

describe("sourceRefForMcpClaim", () => {
  const discordOrigin = {
    channel: "discord" as const,
    personId: PersonId.make("patroza"),
    username: IdentityUsername.make("patroza"),
    actor: { platformId: "95218063095377920", displayName: "patroza" },
  };
  const andrea = {
    personId: "andreasimonecosta",
    username: "andreasimonecosta",
    displayName: "Andrea Simone Costa",
  };

  it("keeps a parent person ahead of the session claim", () => {
    expect(
      sourceRefForMcpClaim({
        claim: andrea,
        parentOrigin: discordOrigin,
      }),
    ).toBe(discordOrigin);
  });

  it("stamps the person claimed on the MCP session", () => {
    expect(sourceRefForMcpClaim({ claim: andrea })).toEqual({
      channel: "bot",
      personId: "andreasimonecosta",
      username: "andreasimonecosta",
      actor: { platformId: "andreasimonecosta", displayName: "Andrea" },
    });
  });

  it("leaves a session with no claim anonymous", () => {
    expect(sourceRefForMcpClaim({ claim: null })).toBeUndefined();
    expect(
      sourceRefForMcpClaim({ claim: { personId: "  ", username: "andreasimonecosta" } }),
    ).toBeUndefined();
  });
});

describe("originParticipantSummary", () => {
  it("seeds a participant only when the origin names a person", () => {
    expect(
      originParticipantSummary(
        {
          channel: "bot",
          personId: "andreasimonecosta",
          username: "andreasimonecosta",
        },
        "2026-10-08T12:00:00.000Z",
      ),
    ).toEqual({
      personId: "andreasimonecosta",
      username: "andreasimonecosta",
      firstChannel: "bot",
      channels: ["bot"],
      firstParticipatedAt: "2026-10-08T12:00:00.000Z",
    });
    expect(
      originParticipantSummary({ channel: "bot" }, "2026-10-08T12:00:00.000Z"),
    ).toBeUndefined();
  });
});

describe("mergeParticipantSummaries", () => {
  it("appends distinct people and keeps origin first", () => {
    const origin = {
      personId: "patroza",
      username: "patroza",
      firstChannel: "discord" as const,
      firstParticipatedAt: "2026-01-01T00:00:00.000Z",
    };
    const merged = mergeParticipantSummaries({
      existing: [origin],
      source: { personId: "julius", username: "julius", channel: "desktop" },
      participatedAt: "2026-01-01T00:01:00.000Z",
      originPersonId: "patroza",
    });
    expect(merged.map((entry) => entry.personId)).toEqual(["patroza", "julius"]);
  });

  it("ignores unmapped sources and folds a person's channels into one summary", () => {
    const existing = [
      {
        personId: "patroza",
        username: "patroza",
        firstChannel: "discord" as const,
        firstParticipatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    expect(
      mergeParticipantSummaries({
        existing,
        source: { channel: "discord" },
        participatedAt: "2026-01-01T00:01:00.000Z",
      }),
    ).toEqual(existing);
    const folded = mergeParticipantSummaries({
      existing,
      source: { personId: "patroza", username: "patroza", channel: "desktop" },
      participatedAt: "2026-01-01T00:02:00.000Z",
    });
    expect(folded).toHaveLength(1);
    expect(folded[0]?.channels).toEqual(["discord", "desktop"]);
    expect(
      mergeParticipantSummaries({
        existing: folded,
        source: { personId: "patroza", username: "patroza", channel: "desktop" },
        participatedAt: "2026-01-01T00:03:00.000Z",
      }),
    ).toBe(folded);
  });
});
