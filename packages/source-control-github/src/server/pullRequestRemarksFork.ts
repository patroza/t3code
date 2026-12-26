/** Fork: reads what packages/source-control-core/src/server/pullRequestRemarksFork.ts describes. */
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  PullRequestProviderError,
  type ProviderRemark,
  type PullRequestProviderApi,
  type ReadRemarks,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as GitHubRest from "./GitHubRest.ts";

// One point: the people behind a reaction would cost a hundred, so only the totals ride along.
const REMARKS = `query ForkRemarks($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
comments(last:100){nodes{id url body createdAt viewerDidAuthor isMinimized author{...Who} editor{...Who}}}
reviews(last:100){nodes{id url body state submittedAt viewerDidAuthor isMinimized author{...Who} editor{...Who}
comments(first:100){totalCount nodes{id url body path line originalLine isMinimized author{...Who} editor{...Who}}}}}}}}
fragment Who on Actor{__typename login ...on User{databaseId}}`;
const EYES = `query ForkEyes($id:ID!){node(id:$id){...on Reactable{reactionGroups{content viewerHasReacted reactors(first:50){nodes{__typename ...on User{login} ...on Bot{login}}}}}}}`;

const Who = Schema.NullOr(
  Schema.Struct({
    __typename: Schema.String,
    login: Schema.String,
    databaseId: Schema.optional(Schema.NullOr(Schema.Number)),
  }),
);
const Text = {
  id: Schema.String,
  url: Schema.String,
  body: Schema.String,
  isMinimized: Schema.Boolean,
  author: Who,
  editor: Who,
};
const nodes = <S extends Schema.Top>(node: S) => Schema.Struct({ nodes: Schema.Array(node) });
const answer = <S extends Schema.Top>(data: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ data })));

const decodeRemarks = answer(
  Schema.Struct({
    repository: Schema.Struct({
      pullRequest: Schema.Struct({
        comments: nodes(
          Schema.Struct({ ...Text, createdAt: Schema.String, viewerDidAuthor: Schema.Boolean }),
        ),
        reviews: nodes(
          Schema.Struct({
            ...Text,
            state: Schema.String,
            submittedAt: Schema.NullOr(Schema.String),
            viewerDidAuthor: Schema.Boolean,
            comments: Schema.Struct({
              totalCount: Schema.Number,
              nodes: Schema.Array(
                Schema.Struct({
                  ...Text,
                  path: Schema.String,
                  line: Schema.NullOr(Schema.Number),
                  originalLine: Schema.NullOr(Schema.Number),
                }),
              ),
            }),
          }),
        ),
      }),
    }),
  }),
);
const decodeEyes = answer(
  Schema.Struct({
    node: Schema.Struct({
      reactionGroups: Schema.NullOr(
        Schema.Array(
          Schema.Struct({
            content: Schema.String,
            viewerHasReacted: Schema.Boolean,
            reactors: nodes(
              Schema.Struct({ __typename: Schema.String, login: Schema.optional(Schema.String) }),
            ),
          }),
        ),
      ),
    }),
  }),
);
const decodePermission = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ permission: Schema.String, user: Schema.Struct({ id: Schema.Number }) }),
  ),
);

type Remarks = Effect.Success<ReturnType<typeof decodeRemarks>>["data"];
type Author = typeof Who.Type;

const editedByOther = (
  texts: ReadonlyArray<{ readonly author: Author; readonly editor: Author }>,
) => texts.some(({ author, editor }) => editor !== null && editor.login !== author?.login);

function toRemarks(data: Remarks): ReadonlyArray<ProviderRemark> {
  const { comments, reviews } = data.repository.pullRequest;
  const authorOf = (author: Author): ProviderRemark["author"] =>
    author === null
      ? null
      : {
          id: author.databaseId ?? null,
          login: author.login,
          isBot: author.__typename !== "User",
        };
  return [
    ...comments.nodes
      .filter((comment) => !comment.isMinimized)
      .map((comment): ProviderRemark => ({
        id: comment.id,
        reviewState: null,
        author: authorOf(comment.author),
        ownAccount: comment.viewerDidAuthor,
        editedByOther: editedByOther([comment]),
        at: comment.createdAt,
        url: comment.url,
        body: comment.body,
        lines: [],
        omittedLines: 0,
        reactTo: comment.id,
      })),
    ...reviews.nodes.flatMap((review): ReadonlyArray<ProviderRemark> => {
      if (review.isMinimized || review.submittedAt === null) return [];
      const lines = review.comments.nodes.filter((line) => !line.isMinimized);
      return [
        {
          id: review.id,
          reviewState: review.state,
          author: authorOf(review.author),
          ownAccount: review.viewerDidAuthor,
          editedByOther: editedByOther([review, ...lines]),
          at: review.submittedAt,
          url: review.url,
          body: review.body,
          lines: lines.map((line) => ({
            id: line.id,
            url: line.url,
            path: line.path,
            line: line.line ?? line.originalLine,
            body: line.body,
          })),
          omittedLines: review.comments.totalCount - review.comments.nodes.length,
          reactTo: review.body.trim() === "" && lines[0] ? lines[0].id : review.id,
        },
      ];
    }),
  ];
}

export const makeReadRemarks = (
  api: Pick<GitHubRest.GitHubRest["Service"], "rest" | "withRepositoryAccount">,
): ReadRemarks => {
  const read = Effect.fn("GitHubRemarks.read")(function* (
    ...[input, asks]: Parameters<ReadRemarks>
  ) {
    const [owner = "", name = ""] = input.repository.split("/");
    const query = (operation: string, text: string, variables: Record<string, unknown>) =>
      api.rest({
        host: input.host,
        operation,
        method: "POST",
        path: "graphql",
        body: { query: text, variables },
      });
    const { body } = yield* query("readRemarks", REMARKS, { owner, name, number: input.number });
    const remarks = toRemarks((yield* decodeRemarks(body)).data);
    return yield* Effect.forEach(remarks, (remark) =>
      Effect.gen(function* () {
        const wanted = asks(remark);
        const { author } = remark;
        // Any failure leaves it null, and without a known right the author is a stranger.
        const permission =
          wanted.permission && author !== null
            ? yield* api
                .rest({
                  host: input.host,
                  operation: "readRemarkAuthorPermission",
                  path: `repos/${input.repository}/collaborators/${encodeURIComponent(author.login)}/permission`,
                })
                .pipe(
                  Effect.flatMap((response) => decodePermission(response.body)),
                  Effect.map(({ permission, user }) => (user.id === author.id ? permission : null)),
                  Effect.orElseSucceed(() => null),
                )
            : null;
        const eyes = wanted.seenBy
          ? (yield* decodeEyes(
              (yield* query("readRemarkEyes", EYES, { id: remark.reactTo })).body,
            )).data.node.reactionGroups?.find(({ content }) => content === "EYES")
          : undefined;
        return {
          ...remark,
          permission,
          seenBy: [
            ...(eyes?.viewerHasReacted ? (["viewer"] as const) : []),
            ...(eyes?.reactors.nodes ?? []).flatMap(({ __typename, login }) =>
              login === undefined ? [] : [{ login, isBot: __typename === "Bot" }],
            ),
          ],
        };
      }),
    );
  });
  return (input, asks) =>
    api.withRepositoryAccount(input, read(input, asks)).pipe(
      Effect.mapError((error) => {
        const limited =
          error._tag === "GitHubApiRateLimitError" ||
          error._tag === "SourceControlRateLimitPausedError";
        return new PullRequestProviderError({
          provider: SourceControlProviderKind.make("github"),
          operation: "readRemarks",
          reason: limited ? "rate-limited" : "failed",
          ...(limited && error.retryAt !== undefined ? { retryAt: error.retryAt } : {}),
          ...(limited && error.resource !== undefined ? { rateLimitResource: error.resource } : {}),
          detail: error.message,
          cause: error,
        });
      }),
    );
};

/** driver.ts's hook: the pull request reader, able to tell whose words a remark holds. */
export const withReadRemarks = <E, R>(make: Effect.Effect<PullRequestProviderApi, E, R>) =>
  Effect.all([make, GitHubRest.GitHubRest]).pipe(
    Effect.map(([api, rest]): PullRequestProviderApi => ({
      ...api,
      readRemarks: makeReadRemarks(rest),
    })),
  );
