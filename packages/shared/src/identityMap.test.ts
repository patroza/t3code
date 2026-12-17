import { describe, expect, it } from "vite-plus/test";

import {
  IdentityMapParseError,
  gitCommitterForPerson,
  normalizeJiraAccountId,
  findPersonByTeamsActor,
  parseIdentityMapDocument,
  resolvePersonByJiraAccountId,
} from "./identityMap.ts";

describe("parseIdentityMapDocument", () => {
  it("parses people map with usernames", () => {
    const people = parseIdentityMapDocument({
      people: {
        patroza: {
          username: "patroza",
          name: "Patrick Roza",
          discord: { id: "95218063095377920" },
          github: { login: "patroza", id: "42661" },
        },
        julius: {
          username: "Julius",
          name: "Julius",
        },
      },
    });
    expect(people).toHaveLength(2);
    expect(people[0]?.username).toBe("patroza");
    expect(people[1]?.username).toBe("julius");
    expect(people[1]?.personId).toBe("julius");
  });

  it("rejects free-form invalid usernames", () => {
    expect(() =>
      parseIdentityMapDocument({
        people: [{ username: "pat roza", name: "Bad" }],
      }),
    ).toThrow(IdentityMapParseError);
  });

  it("rejects duplicate usernames", () => {
    expect(() =>
      parseIdentityMapDocument({
        people: [
          { username: "a", personId: "a" },
          { username: "a", personId: "b" },
        ],
      }),
    ).toThrow(/duplicate username/);
  });

  it("returns empty for empty document", () => {
    expect(parseIdentityMapDocument({})).toEqual([]);
    expect(parseIdentityMapDocument({ people: [] })).toEqual([]);
  });

  it("resolves people by Jira accountId", () => {
    const people = parseIdentityMapDocument({
      people: {
        patroza: {
          username: "patroza",
          jira: { accountId: "712020:abc" },
        },
      },
    });
    expect(normalizeJiraAccountId("accountid:712020:ABC")).toBe("712020:abc");
    expect(resolvePersonByJiraAccountId(people, "712020:abc")?.username).toBe("patroza");
    expect(resolvePersonByJiraAccountId(people, "nope")).toBeNull();
  });

  it("resolves people by Teams Azure AD object id", () => {
    const people = parseIdentityMapDocument({
      people: {
        patroza: {
          username: "patroza",
          teamsAadObjectId: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
          teamsUserId: "29:patroza",
        },
      },
    });
    expect(
      findPersonByTeamsActor(people, { userId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" })?.username,
    ).toBe("patroza");
    expect(findPersonByTeamsActor(people, { userId: "29:patroza" })?.username).toBe("patroza");
    expect(findPersonByTeamsActor(people, { aadObjectId: "nope" })).toBeNull();
  });
});

describe("gitCommitterForPerson", () => {
  const person = (raw: Record<string, unknown>) => {
    const [parsed] = parseIdentityMapDocument({ people: [{ username: "pat", ...raw }] });
    return gitCommitterForPerson(parsed!);
  };

  it("prefers the person's own email and name", () => {
    expect(
      person({
        name: "Patrick Roza",
        email: "pat@example.com",
        github: { login: "patroza", id: "42661", email: "gh@example.com" },
      }),
    ).toEqual({ name: "Patrick Roza", email: "pat@example.com" });
  });

  it("falls back to the GitHub email, then the account's no-reply address", () => {
    expect(person({ github: { login: "patroza", email: "gh@example.com" } })?.email).toBe(
      "gh@example.com",
    );
    expect(person({ github: { login: "patroza", id: "42661" } })).toEqual({
      name: "pat",
      email: "42661+patroza@users.noreply.github.com",
    });
  });

  it("is undefined for a person with no address", () => {
    expect(person({ name: "Pat", github: { login: "patroza" } })).toBeUndefined();
  });
});
