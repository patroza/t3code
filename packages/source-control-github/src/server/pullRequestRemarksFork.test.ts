import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { GitHubApiNotFoundError } from "./GitHubRequestPolicy.ts";
import { makeReadRemarks } from "./pullRequestRemarksFork.ts";

const who = (login: string, databaseId: number) => ({ __typename: "User", login, databaseId });
const text = (id: string, author: ReturnType<typeof who>, body: string) => ({
  id,
  url: `https://github.com/acme/app/pull/1#${id}`,
  body,
  isMinimized: false,
  author,
  editor: null as ReturnType<typeof who> | null,
});
const owner = who("owner", 7);
const comment = (id: string, login: string, databaseId: number) => ({
  ...text(id, who(login, databaseId), "@omegent-app go"),
  createdAt: "2026-12-26T12:00:00Z",
  viewerDidAuthor: false,
});

/** Answers as GitHub does, in the shape the query asks for. */
const readFrom = (permissions: Record<string, { permission: string; id: number }>) => {
  const answer = (data: unknown) =>
    Effect.succeed({
      status: 200,
      headers: {},
      body: JSON.stringify(data),
      truncated: false,
      invalidUtf8: false,
    });
  return makeReadRemarks({
    withRepositoryAccount: (_input, effect) => effect,
    rest: ({ path, host, operation, body }) => {
      if (path !== "graphql") {
        const known = permissions[path.split("/").at(-2)!];
        return known === undefined
          ? Effect.fail(new GitHubApiNotFoundError({ host, operation }))
          : answer({ permission: known.permission, user: { id: known.id } });
      }
      if ((body as { query: string }).query.includes("ForkEyes")) {
        return answer({
          data: {
            node: {
              reactionGroups: [
                {
                  content: "EYES",
                  viewerHasReacted: false,
                  reactors: { nodes: [{ __typename: "Bot", login: "omegent-app" }] },
                },
              ],
            },
          },
        });
      }
      const line = {
        ...text("line-1", owner, "Rename this"),
        path: "src/a.ts",
        line: null,
        originalLine: 12,
      };
      const review = {
        state: "COMMENTED",
        submittedAt: "2026-12-26T12:01:00Z",
        viewerDidAuthor: false,
        comments: { totalCount: 1, nodes: [line] },
      };
      return answer({
        data: {
          repository: {
            pullRequest: {
              comments: {
                nodes: [
                  comment("writer", "writer", 1),
                  comment("reader", "reader", 2),
                  comment("renamed", "renamed", 3),
                  comment("unknown", "unknown", 4),
                ],
              },
              reviews: {
                nodes: [
                  { ...text("review-1", owner, ""), ...review },
                  {
                    ...text("review-2", owner, "Mine"),
                    ...review,
                    comments: {
                      totalCount: 1,
                      nodes: [{ ...line, editor: who("colleague", 8) }],
                    },
                  },
                  { ...text("draft", owner, "Not sent"), ...review, submittedAt: null },
                ],
              },
            },
          },
        },
      });
    },
  });
};

it.effect("says whose words a remark holds only as far as GitHub confirms it", () =>
  Effect.gen(function* () {
    const read = readFrom({
      writer: { permission: "write", id: 1 },
      reader: { permission: "read", id: 2 },
      renamed: { permission: "admin", id: 99 },
    });
    const remarks = yield* read(
      { cwd: "/", host: "github.com", repository: "acme/app", number: 1 },
      (remark) => ({
        permission: remark.reviewState === null,
        seenBy: remark.id === "review-1",
      }),
    );
    assert.deepEqual(
      remarks.map(({ id, permission }) => [id, permission]),
      [
        ["writer", "write"],
        ["reader", "read"],
        // The login belongs to another account by now.
        ["renamed", null],
        // GitHub answered with an error.
        ["unknown", null],
        ["review-1", null],
        ["review-2", null],
      ],
    );
    const [review, edited] = remarks.slice(4);
    assert.deepEqual(review!.author, { id: 7, login: "owner", isBot: false });
    assert.equal(review!.lines[0]!.line, 12);
    // GitHub shows no reaction on a review without a text.
    assert.equal(review!.reactTo, "line-1");
    assert.deepEqual(review!.seenBy, [{ login: "omegent-app", isBot: true }]);
    assert.isFalse(review!.editedByOther);
    assert.isTrue(edited!.editedByOther);
  }),
);
