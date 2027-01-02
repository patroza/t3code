/**
 * Multica's REST API, authenticated with a Personal Access Token (`mul_...`) in `Authorization: Bearer`
 * and workspace-scoped via `X-Workspace-ID`. Supports both Multica Cloud (`https://api.multica.ai`)
 * and self-hosted deployments.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import {
  MULTICA_HOST,
  MULTICA_KIND,
  canonicalMulticaAppHost,
  defaultMulticaAppOrigin,
  normalizeMulticaAppOrigin,
  normalizeMulticaServerOrigin,
} from "../shared/issueUrl.ts";

export const KIND = MULTICA_KIND;
const REQUEST_TIMEOUT = "30 seconds";

const UserSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  email: Schema.String,
  avatar_url: Schema.optional(Schema.NullOr(Schema.String)),
});
export type MulticaUser = typeof UserSchema.Type;

const AppConfigSchema = Schema.Struct({
  daemon_app_url: Schema.optional(Schema.NullOr(Schema.String)),
  daemon_server_url: Schema.optional(Schema.NullOr(Schema.String)),
});
export type MulticaAppConfig = typeof AppConfigSchema.Type;

const WorkspaceSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  slug: Schema.String,
  issue_prefix: Schema.optional(Schema.NullOr(Schema.String)),
});
export type MulticaWorkspace = typeof WorkspaceSchema.Type;

const MemberSchema = Schema.Struct({
  id: Schema.String,
  user_id: Schema.String,
  role: Schema.String,
  name: Schema.String,
  email: Schema.String,
  avatar_url: Schema.optional(Schema.NullOr(Schema.String)),
});
export type MulticaMember = typeof MemberSchema.Type;

const LabelSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  color: Schema.optional(Schema.NullOr(Schema.String)),
});
export type MulticaLabel = typeof LabelSchema.Type;

const LabelsResponseSchema = Schema.Struct({
  labels: Schema.Array(LabelSchema),
});

const StatusSchema = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  name: Schema.String,
  category: Schema.String,
  position: Schema.optional(Schema.Number),
  archived_at: Schema.optional(Schema.NullOr(Schema.String)),
});
export type MulticaStatus = typeof StatusSchema.Type;

const StatusesResponseSchema = Schema.Struct({
  statuses: Schema.Array(StatusSchema),
});

const ReactionSchema = Schema.Struct({
  id: Schema.String,
  actor_type: Schema.String,
  actor_id: Schema.String,
  emoji: Schema.String,
  created_at: Schema.optional(Schema.String),
});
export type MulticaReaction = typeof ReactionSchema.Type;

const IssueSchema = Schema.Struct({
  id: Schema.String,
  workspace_id: Schema.String,
  number: Schema.Number,
  identifier: Schema.String,
  title: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.String,
  status_category: Schema.optional(Schema.NullOr(Schema.String)),
  status_name: Schema.optional(Schema.NullOr(Schema.String)),
  priority: Schema.optional(Schema.NullOr(Schema.String)),
  assignee_type: Schema.optional(Schema.NullOr(Schema.String)),
  assignee_id: Schema.optional(Schema.NullOr(Schema.String)),
  creator_type: Schema.optional(Schema.NullOr(Schema.String)),
  creator_id: Schema.optional(Schema.NullOr(Schema.String)),
  labels: Schema.optional(Schema.NullOr(Schema.Array(LabelSchema))),
  reactions: Schema.optional(Schema.NullOr(Schema.Array(ReactionSchema))),
  created_at: Schema.String,
  updated_at: Schema.String,
});
export type MulticaIssue = typeof IssueSchema.Type;

const ListIssuesResponseSchema = Schema.Struct({
  issues: Schema.Array(IssueSchema),
  total: Schema.optional(Schema.Number),
  created_by_user_id: Schema.optional(Schema.NullOr(Schema.String)),
});

const SubscribedIssueIdsSchema = Schema.Struct({
  issue_ids: Schema.Array(Schema.String),
});

const CommentSchema = Schema.Struct({
  id: Schema.String,
  issue_id: Schema.String,
  author_type: Schema.String,
  author_id: Schema.String,
  content: Schema.String,
  reactions: Schema.optional(Schema.NullOr(Schema.Array(ReactionSchema))),
  created_at: Schema.String,
  updated_at: Schema.optional(Schema.String),
  deleted_at: Schema.optional(Schema.NullOr(Schema.String)),
});
export type MulticaComment = typeof CommentSchema.Type;

const ErrorBodySchema = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.optional(Schema.NullOr(Schema.String)),
    message: Schema.optional(Schema.NullOr(Schema.String)),
    code: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodeErrorBody = Schema.decodeUnknownOption(ErrorBodySchema);

interface MulticaSite {
  readonly serverOrigin: string;
  readonly token: string;
}

export const fail = (
  operation: string,
  reason: IssueTrackerError["reason"],
  detail: string,
  extra: { readonly retryAt?: number | undefined; readonly cause?: unknown } = {},
) =>
  new IssueTrackerError({
    tracker: KIND,
    operation,
    reason,
    detail,
    ...(extra.retryAt === undefined ? {} : { retryAt: extra.retryAt }),
    ...(extra.cause === undefined ? {} : { cause: extra.cause }),
  });

function toSite(operation: string, credential: IssueTrackerCredential) {
  const serverOrigin = normalizeMulticaServerOrigin(credential.fields["server"] ?? "");
  if (serverOrigin === null) {
    return Effect.fail(
      fail(
        operation,
        "unauthenticated",
        "Enter the Multica server URL as api.multica.ai or https://api.example.com.",
      ),
    );
  }
  const token = credential.token.trim();
  if (token.length === 0) {
    return Effect.fail(
      fail(operation, "unauthenticated", "Enter a Multica personal access token."),
    );
  }
  return Effect.succeed<MulticaSite>({ serverOrigin, token });
}

function retryAtFromHeaders(
  headers: Readonly<Record<string, string | undefined>>,
  now: number,
): number | undefined {
  const retryAfter = headers["retry-after"]?.trim();
  if (retryAfter !== undefined && /^\d+$/u.test(retryAfter)) {
    const seconds = Number(retryAfter);
    if (Number.isSafeInteger(seconds)) return now + seconds * 1_000;
  }
  const reset = headers["x-ratelimit-requests-reset"]?.trim();
  if (reset !== undefined && /^\d+$/u.test(reset)) {
    const epochMs = Number(reset);
    if (Number.isSafeInteger(epochMs) && epochMs > now) return epochMs;
  }
  return undefined;
}

type Query = Readonly<Record<string, string | number | undefined>>;

export interface MulticaIssuesPage {
  readonly issues: ReadonlyArray<MulticaIssue>;
  readonly total: number;
  readonly createdByUserId?: string | null | undefined;
}

export class MulticaApi extends Context.Service<
  MulticaApi,
  {
    /** Configured Multica app hosts (always includes Cloud `multica.ai` plus resolved self-hosted app hosts). */
    readonly knownAppHosts: ReadonlySet<string>;
    readonly serverOrigin: (
      credential?: IssueTrackerCredential,
    ) => Effect.Effect<string, IssueTrackerError>;
    readonly resolveAppOrigin: (
      credential?: IssueTrackerCredential,
    ) => Effect.Effect<string, IssueTrackerError>;
    readonly getMe: (
      credential?: IssueTrackerCredential,
    ) => Effect.Effect<MulticaUser, IssueTrackerError>;
    readonly listWorkspaces: (
      credential?: IssueTrackerCredential,
    ) => Effect.Effect<ReadonlyArray<MulticaWorkspace>, IssueTrackerError>;
    readonly listMembers: (
      workspaceId: string,
    ) => Effect.Effect<ReadonlyArray<MulticaMember>, IssueTrackerError>;
    readonly listStatuses: (
      workspaceId: string,
    ) => Effect.Effect<ReadonlyArray<MulticaStatus>, IssueTrackerError>;
    readonly listLabels: (
      workspaceId: string,
    ) => Effect.Effect<ReadonlyArray<MulticaLabel>, IssueTrackerError>;
    readonly listSubscribedIssueIds: (
      workspaceId: string,
    ) => Effect.Effect<ReadonlyArray<string>, IssueTrackerError>;
    readonly listIssues: (
      workspaceId: string,
      query: Query,
    ) => Effect.Effect<MulticaIssuesPage, IssueTrackerError>;
    readonly queryIssues: (
      workspaceId: string,
      filters: Readonly<Record<string, string>>,
    ) => Effect.Effect<MulticaIssuesPage, IssueTrackerError>;
    readonly getIssue: (
      workspaceId: string,
      idOrIdentifier: string,
    ) => Effect.Effect<MulticaIssue, IssueTrackerError>;
    readonly createIssue: (
      workspaceId: string,
      body: {
        readonly title: string;
        readonly description?: string | undefined;
        readonly assignee_type?: string | null | undefined;
        readonly assignee_id?: string | null | undefined;
        readonly label_ids?: ReadonlyArray<string> | undefined;
      },
    ) => Effect.Effect<MulticaIssue, IssueTrackerError>;
    readonly updateIssue: (
      workspaceId: string,
      issueId: string,
      body: {
        readonly title?: string | undefined;
        readonly description?: string | undefined;
        readonly status?: string | undefined;
        readonly assignee_type?: string | null | undefined;
        readonly assignee_id?: string | null | undefined;
      },
    ) => Effect.Effect<MulticaIssue, IssueTrackerError>;
    readonly attachLabel: (
      workspaceId: string,
      issueId: string,
      labelId: string,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly detachLabel: (
      workspaceId: string,
      issueId: string,
      labelId: string,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly listComments: (
      workspaceId: string,
      issueId: string,
      options?: { readonly summary?: boolean; readonly compact?: boolean },
    ) => Effect.Effect<ReadonlyArray<MulticaComment>, IssueTrackerError>;
    readonly createComment: (
      workspaceId: string,
      issueId: string,
      content: string,
    ) => Effect.Effect<MulticaComment, IssueTrackerError>;
    readonly setIssueReaction: (
      workspaceId: string,
      issueId: string,
      emoji: string,
      reacted: boolean,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly setCommentReaction: (
      workspaceId: string,
      commentId: string,
      emoji: string,
      reacted: boolean,
    ) => Effect.Effect<void, IssueTrackerError>;
  }
>()("@t3tools/issue-tracker-multica/server/MulticaApi") {}

export const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const host = yield* IssueTrackerHost.IssueTrackerHost;
  const appOriginByServer = new Map<string, string>();
  /** Verified self-hosted app hosts keyed by account (`"primary"` or accountId) so disconnects evict cleanly. */
  const appHostByAccount = new Map<string, string>();
  const knownAppHosts = new Set<string>([MULTICA_HOST]);

  const rebuildKnownAppHosts = () => {
    knownAppHosts.clear();
    knownAppHosts.add(MULTICA_HOST);
    for (const host of appHostByAccount.values()) {
      knownAppHosts.add(host);
    }
  };

  const recordAccountAppOrigin = (accountKey: string, origin: string) => {
    const parsed = URL.parse(origin);
    if (parsed === null) return;
    const normalized = canonicalMulticaAppHost(parsed.host);
    if (normalized !== MULTICA_HOST) {
      appHostByAccount.set(accountKey, normalized);
      rebuildKnownAppHosts();
    }
  };

  const clearAccountAppOrigin = (accountKey: string) => {
    if (appHostByAccount.delete(accountKey)) {
      rebuildKnownAppHosts();
    }
  };

  const currentAccountKey = IssueTrackerHost.IssueTrackerAccount.pipe(
    Effect.map((accountId) => accountId ?? "primary"),
  );

  const site = (operation: string, credential?: IssueTrackerCredential) =>
    credential !== undefined
      ? toSite(operation, credential)
      : Effect.gen(function* () {
          const accountKey = yield* currentAccountKey;
          const stored = yield* host.credentials.get(KIND);
          if (Option.isNone(stored)) {
            clearAccountAppOrigin(accountKey);
            return yield* fail(
              operation,
              "unauthenticated",
              "Multica is not connected. Add your server URL and personal access token in Settings.",
            );
          }
          return yield* toSite(operation, stored.value);
        });

  const withTimeout = <A>(operation: string, effect: Effect.Effect<A, IssueTrackerError>) =>
    effect.pipe(
      Effect.timeoutOption(REQUEST_TIMEOUT),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(fail(operation, "failed", "Multica did not respond in time.")),
          onSome: Effect.succeed,
        }),
      ),
    );

  const executeAndCheck = Effect.fn("MulticaApi.executeAndCheck")(function* (
    operation: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    options: {
      readonly credential?: IssueTrackerCredential | undefined;
      readonly workspaceId?: string | undefined;
      readonly query?: Query | undefined;
      readonly body?: unknown;
    } = {},
  ) {
    const resolved = yield* site(operation, options.credential);
    const url = new URL(path, resolved.serverOrigin);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    let request = HttpClientRequest.make(method)(url.toString()).pipe(
      HttpClientRequest.bearerToken(resolved.token),
      HttpClientRequest.acceptJson,
      HttpClientRequest.setHeader("user-agent", "t3-code-multica-tracker"),
    );
    if (options.workspaceId !== undefined) {
      request = request.pipe(HttpClientRequest.setHeader("x-workspace-id", options.workspaceId));
    }
    if (options.body !== undefined) {
      request = request.pipe(HttpClientRequest.bodyJsonUnsafe(options.body));
    }
    const response = yield* http.execute(request).pipe(
      Effect.mapError((cause) =>
        fail(operation, "failed", `Could not reach Multica at ${resolved.serverOrigin}.`, {
          cause,
        }),
      ),
    );
    if (response.status >= 200 && response.status < 300) return response;

    const text = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    const parsed = decodeErrorBody(text);
    const detail = Option.match(parsed, {
      onNone: () => `Multica returned HTTP ${response.status}.`,
      onSome: (body) =>
        body.error?.trim() || body.message?.trim() || `Multica returned HTTP ${response.status}.`,
    });
    // Only 401 means invalid/expired credentials; 403 is a permission/role denial and must not
    // mark the tracker unconfigured across the workspace.
    if (response.status === 401) {
      return yield* fail(operation, "unauthenticated", detail);
    }
    if (response.status === 404) {
      return yield* fail(operation, "not-found", detail);
    }
    if (response.status === 429) {
      const now = yield* Clock.currentTimeMillis;
      return yield* fail(operation, "rate-limited", detail, {
        retryAt: retryAtFromHeaders(response.headers, now),
      });
    }
    return yield* fail(operation, "failed", detail);
  });

  const send = (
    operation: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    options?: {
      readonly credential?: IssueTrackerCredential | undefined;
      readonly workspaceId?: string | undefined;
      readonly query?: Query | undefined;
      readonly body?: unknown;
    },
  ) => withTimeout(operation, executeAndCheck(operation, method, path, options));

  const json = <A, I>(
    operation: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    schema: Schema.Codec<A, I>,
    options?: {
      readonly credential?: IssueTrackerCredential | undefined;
      readonly workspaceId?: string | undefined;
      readonly query?: Query | undefined;
      readonly body?: unknown;
    },
  ) =>
    withTimeout(
      operation,
      executeAndCheck(operation, method, path, options).pipe(
        Effect.flatMap((response) =>
          HttpClientResponse.schemaBodyJson(schema)(response).pipe(
            Effect.mapError((cause) =>
              fail(
                operation,
                "failed",
                `Multica returned an unexpected response: ${Cause.pretty(Cause.fail(cause))}`,
                { cause },
              ),
            ),
          ),
        ),
      ),
    );

  const serverOrigin: MulticaApi["Service"]["serverOrigin"] = (credential) =>
    site("serverOrigin", credential).pipe(Effect.map((resolved) => resolved.serverOrigin));

  const resolveAppOrigin: MulticaApi["Service"]["resolveAppOrigin"] = Effect.fn(
    "MulticaApi.resolveAppOrigin",
  )(function* (credential) {
    const accountKey = yield* currentAccountKey;
    const resolved = yield* site("resolveAppOrigin", credential);
    const cached = appOriginByServer.get(resolved.serverOrigin);
    if (cached !== undefined) {
      recordAccountAppOrigin(accountKey, cached);
      return cached;
    }
    const fallback = defaultMulticaAppOrigin(resolved.serverOrigin);
    const configResult = yield* json("config", "GET", "/api/config", AppConfigSchema, {
      credential,
    }).pipe(
      Effect.map((config) => ({ ok: true as const, config })),
      Effect.orElseSucceed(() => ({ ok: false as const, config: null })),
    );
    const appOrigin = normalizeMulticaAppOrigin(configResult.config?.daemon_app_url) ?? fallback;
    // Only cache and register the app host when /api/config actually succeeded so a transient
    // error never poisons split-origin self-hosted deployments with the API host.
    if (configResult.ok) {
      appOriginByServer.set(resolved.serverOrigin, appOrigin);
      recordAccountAppOrigin(accountKey, appOrigin);
    }
    return appOrigin;
  });

  const toIssuesPage = (res: typeof ListIssuesResponseSchema.Type): MulticaIssuesPage => ({
    issues: res.issues,
    total: res.total ?? res.issues.length,
    createdByUserId: res.created_by_user_id,
  });

  return MulticaApi.of({
    knownAppHosts,
    serverOrigin,
    resolveAppOrigin,
    getMe: Effect.fn("MulticaApi.getMe")((credential) =>
      json("getMe", "GET", "/api/me", UserSchema, { credential }),
    ),
    listWorkspaces: Effect.fn("MulticaApi.listWorkspaces")((credential) =>
      json("listWorkspaces", "GET", "/api/workspaces", Schema.Array(WorkspaceSchema), {
        credential,
      }),
    ),
    listMembers: Effect.fn("MulticaApi.listMembers")((workspaceId) =>
      json(
        "listMembers",
        "GET",
        `/api/workspaces/${encodeURIComponent(workspaceId)}/members`,
        Schema.Array(MemberSchema),
        { workspaceId },
      ),
    ),
    listStatuses: Effect.fn("MulticaApi.listStatuses")((workspaceId) =>
      json("listStatuses", "GET", "/api/issue-statuses", StatusesResponseSchema, {
        workspaceId,
      }).pipe(Effect.map((res) => res.statuses)),
    ),
    listLabels: Effect.fn("MulticaApi.listLabels")((workspaceId) =>
      json("listLabels", "GET", "/api/labels", LabelsResponseSchema, {
        workspaceId,
        query: { resource_type: "issue" },
      }).pipe(Effect.map((res) => res.labels)),
    ),
    listSubscribedIssueIds: Effect.fn("MulticaApi.listSubscribedIssueIds")((workspaceId) =>
      json("listSubscribedIssueIds", "GET", "/api/issues/subscribed", SubscribedIssueIdsSchema, {
        workspaceId,
      }).pipe(Effect.map((res) => res.issue_ids)),
    ),
    listIssues: Effect.fn("MulticaApi.listIssues")((workspaceId, query) =>
      json("listIssues", "GET", "/api/issues", ListIssuesResponseSchema, {
        workspaceId,
        query,
      }).pipe(Effect.map(toIssuesPage)),
    ),
    queryIssues: Effect.fn("MulticaApi.queryIssues")((workspaceId, filters) =>
      json("queryIssues", "POST", "/api/issues/query", ListIssuesResponseSchema, {
        workspaceId,
        body: filters,
      }).pipe(Effect.map(toIssuesPage)),
    ),
    getIssue: Effect.fn("MulticaApi.getIssue")((workspaceId, idOrIdentifier) =>
      json("getIssue", "GET", `/api/issues/${encodeURIComponent(idOrIdentifier)}`, IssueSchema, {
        workspaceId,
      }),
    ),
    createIssue: Effect.fn("MulticaApi.createIssue")((workspaceId, body) =>
      json("createIssue", "POST", "/api/issues", IssueSchema, { workspaceId, body }),
    ),
    updateIssue: Effect.fn("MulticaApi.updateIssue")((workspaceId, issueId, body) =>
      json("updateIssue", "PUT", `/api/issues/${encodeURIComponent(issueId)}`, IssueSchema, {
        workspaceId,
        body,
      }),
    ),
    attachLabel: Effect.fn("MulticaApi.attachLabel")((workspaceId, issueId, labelId) =>
      send("attachLabel", "POST", `/api/issues/${encodeURIComponent(issueId)}/labels`, {
        workspaceId,
        body: { label_id: labelId },
      }).pipe(Effect.asVoid),
    ),
    detachLabel: Effect.fn("MulticaApi.detachLabel")((workspaceId, issueId, labelId) =>
      send(
        "detachLabel",
        "DELETE",
        `/api/issues/${encodeURIComponent(issueId)}/labels/${encodeURIComponent(labelId)}`,
        { workspaceId },
      ).pipe(Effect.asVoid),
    ),
    listComments: Effect.fn("MulticaApi.listComments")((workspaceId, issueId, options) =>
      json(
        "listComments",
        "GET",
        `/api/issues/${encodeURIComponent(issueId)}/comments`,
        Schema.Array(CommentSchema),
        {
          workspaceId,
          query: {
            ...(options?.summary ? { summary: "true" } : {}),
            ...(options?.compact ? { compact: "true" } : {}),
          },
        },
      ),
    ),
    createComment: Effect.fn("MulticaApi.createComment")((workspaceId, issueId, content) =>
      json(
        "createComment",
        "POST",
        `/api/issues/${encodeURIComponent(issueId)}/comments`,
        CommentSchema,
        { workspaceId, body: { content, type: "comment" } },
      ),
    ),
    setIssueReaction: Effect.fn("MulticaApi.setIssueReaction")(
      (workspaceId, issueId, emoji, reacted) =>
        send(
          "setReaction",
          reacted ? "POST" : "DELETE",
          `/api/issues/${encodeURIComponent(issueId)}/reactions`,
          { workspaceId, body: { emoji } },
        ).pipe(Effect.asVoid),
    ),
    setCommentReaction: Effect.fn("MulticaApi.setCommentReaction")(
      (workspaceId, commentId, emoji, reacted) =>
        send(
          "setReaction",
          reacted ? "POST" : "DELETE",
          `/api/comments/${encodeURIComponent(commentId)}/reactions`,
          { workspaceId, body: { emoji } },
        ).pipe(Effect.asVoid),
    ),
  });
});

export const layer = Layer.effect(MulticaApi, make);
