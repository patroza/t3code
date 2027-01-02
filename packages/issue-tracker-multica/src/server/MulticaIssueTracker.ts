/**
 * Multica as a standalone issue tracker. A scope is a Multica workspace slug (e.g. `acme`) and an
 * issue key is its workspace identifier (e.g. `MUL-123`). Supports both Multica Cloud
 * (`api.multica.ai` / `multica.ai`) and self-hosted deployments.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type {
  IssueActor,
  IssueCapabilities,
  IssueComment,
  IssueReaction,
  IssueReactionContent,
  IssueState,
  IssueViewerPermissions,
  StandaloneIssueTrackerDescriptor,
} from "@t3tools/contracts/issue";
import type {
  StandaloneIssueTrackerApi,
  TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";

import {
  MULTICA_HOST,
  MULTICA_ISSUE_IDENTIFIER_PATTERN,
  canonicalMulticaAppHost,
  multicaIssueUrl,
  parseMulticaIssueUrl,
} from "../shared/issueUrl.ts";
import * as MulticaApi from "./MulticaApi.ts";

const DESCRIPTOR: StandaloneIssueTrackerDescriptor = {
  tracker: MulticaApi.KIND,
  displayName: "Multica",
  host: MULTICA_HOST,
  scopeNoun: "workspace",
  credential: {
    label: "Personal access token",
    helpUrl: "https://multica.ai/docs/auth-tokens",
    fields: [{ key: "server", label: "Server URL", placeholder: "api.multica.ai" }],
  },
};

/**
 * Truthful capabilities backed by verified Multica REST endpoints.
 * Templates, timeline events, and linked pull requests are left false until mapped cleanly.
 */
const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: true,
  templates: false,
  linkedPullRequests: false,
  events: false,
  search: true,
};

/** Multica enforces workspace roles server-side and returns clear HTTP errors on refusal. */
const VIEWER_PERMISSIONS: IssueViewerPermissions = {
  setState: true,
  comment: true,
  edit: true,
  labels: true,
  assignees: true,
};

type CanonicalStatusCategory = "unstarted" | "started" | "done" | "closed";

const BUILTIN_STATUS_LABELS: Readonly<
  Record<string, { readonly name: string; readonly category: CanonicalStatusCategory }>
> = {
  backlog: { name: "Backlog", category: "unstarted" },
  todo: { name: "Todo", category: "unstarted" },
  in_progress: { name: "In Progress", category: "started" },
  in_review: { name: "In Review", category: "started" },
  blocked: { name: "Blocked", category: "started" },
  done: { name: "Done", category: "done" },
  cancelled: { name: "Cancelled", category: "closed" },
};

/**
 * Multica's `WireCategory` emits the 7 legacy status enum values (`backlog`, `todo`, `in_progress`,
 * `in_review`, `blocked`, `done`, `cancelled`) on both `/api/issue-statuses` and issue responses;
 * canonical 4-value categories (`unstarted`, `started`, `done`, `closed`) are also accepted.
 */
const WIRE_CATEGORY_TO_CANONICAL: Readonly<Record<string, CanonicalStatusCategory>> = {
  unstarted: "unstarted",
  backlog: "unstarted",
  todo: "unstarted",
  started: "started",
  in_progress: "started",
  in_review: "started",
  blocked: "started",
  done: "done",
  closed: "closed",
  cancelled: "closed",
  canceled: "closed",
};

const CATEGORY_ORDER: ReadonlyArray<CanonicalStatusCategory> = [
  "unstarted",
  "started",
  "done",
  "closed",
];

/** Maximum server pages scanned when intersecting multi-label AND filters client-side. */
const MULTI_LABEL_SCAN_MAX_PAGES = 10;
const MULTI_LABEL_SCAN_PAGE_SIZE = 100;

const EMOJI_BY_CONTENT: Record<IssueReactionContent, string> = {
  "thumbs-up": "👍",
  "thumbs-down": "👎",
  laugh: "😄",
  hooray: "🎉",
  confused: "😕",
  heart: "❤️",
  rocket: "🚀",
  eyes: "👀",
};

const EMOJI_ALIAS_BY_CONTENT: Record<IssueReactionContent, string> = {
  "thumbs-up": "+1",
  "thumbs-down": "-1",
  laugh: "smile",
  hooray: "tada",
  confused: "confused",
  heart: "heart",
  rocket: "rocket",
  eyes: "eyes",
};

const CONTENT_BY_EMOJI = new Map(
  [EMOJI_BY_CONTENT, EMOJI_ALIAS_BY_CONTENT].flatMap((table) =>
    Object.entries(table).map(
      ([content, emoji]) => [emoji, content as IssueReactionContent] as const,
    ),
  ),
);

function iso(value: string): string {
  return Option.match(DateTime.make(value), {
    onNone: () => value,
    onSome: DateTime.formatIso,
  });
}

function normalizeIdentifier(key: string): string | null {
  const trimmed = key.trim();
  return MULTICA_ISSUE_IDENTIFIER_PATTERN.test(trimmed) ? trimmed.toUpperCase() : null;
}

function statusCategoryFor(
  statusKey: string,
  explicitCategory?: string | null,
): CanonicalStatusCategory {
  const normalized = explicitCategory?.trim().toLowerCase();
  if (normalized !== undefined) {
    const mapped = WIRE_CATEGORY_TO_CANONICAL[normalized];
    if (mapped !== undefined) return mapped;
  }
  return BUILTIN_STATUS_LABELS[statusKey]?.category ?? "started";
}

function statusDisplayName(
  statusKey: string,
  explicitName?: string | null,
  catalogByKey?: ReadonlyMap<string, MulticaApi.MulticaStatus>,
): string {
  const explicit = explicitName?.trim();
  if (explicit !== undefined && explicit.length > 0) return explicit;
  const fromCatalog = catalogByKey?.get(statusKey)?.name.trim();
  if (fromCatalog !== undefined && fromCatalog.length > 0) return fromCatalog;
  return BUILTIN_STATUS_LABELS[statusKey]?.name ?? statusKey;
}

function toIssueState(
  statusKey: string,
  explicitName?: string | null,
  explicitCategory?: string | null,
  catalogByKey?: ReadonlyMap<string, MulticaApi.MulticaStatus>,
): IssueState {
  const catalogEntry = catalogByKey?.get(statusKey);
  const category = statusCategoryFor(statusKey, explicitCategory ?? catalogEntry?.category);
  const name = statusDisplayName(statusKey, explicitName, catalogByKey);
  if (category === "done") {
    return { category: "closed", name, closeReason: "completed" };
  }
  if (category === "closed") {
    return { category: "closed", name, closeReason: "canceled" };
  }
  return { category: "open", name };
}

function toStates(statuses: ReadonlyArray<MulticaApi.MulticaStatus>): ReadonlyArray<IssueState> {
  return statuses
    .filter((status) => status.archived_at == null)
    .toSorted((left, right) => {
      const leftRank = CATEGORY_ORDER.indexOf(statusCategoryFor(left.key, left.category));
      const rightRank = CATEGORY_ORDER.indexOf(statusCategoryFor(right.key, right.category));
      return leftRank - rightRank || (left.position ?? 0) - (right.position ?? 0);
    })
    .map((status) => toIssueState(status.key, status.name, status.category));
}

function memberToActor(member: MulticaApi.MulticaMember): IssueActor {
  return {
    login: member.email.trim() || member.name.trim() || member.user_id,
    name: member.name.trim() || null,
    avatarUrl: member.avatar_url ?? null,
  };
}

function userToLogin(user: MulticaApi.MulticaUser): string {
  return user.email.trim() || user.name.trim() || user.id;
}

function actorFor(
  actorType: string | null | undefined,
  actorId: string | null | undefined,
  membersByUserId: ReadonlyMap<string, MulticaApi.MulticaMember>,
): IssueActor | null {
  if (actorId == null || actorId.trim().length === 0) return null;
  if (actorType === "member" || actorType == null) {
    const member = membersByUserId.get(actorId);
    if (member !== undefined) return memberToActor(member);
  }
  return {
    login: actorId,
    name: null,
    avatarUrl: null,
    ...(actorType === "agent" || actorType === "squad" ? { isBot: true } : {}),
  };
}

function toReactions(
  reactions: ReadonlyArray<MulticaApi.MulticaReaction> | null | undefined,
  viewerUserId: string | null,
  membersByUserId: ReadonlyMap<string, MulticaApi.MulticaMember>,
): IssueReaction[] {
  const grouped = new Map<IssueReactionContent, IssueReaction>();
  for (const reaction of reactions ?? []) {
    const content = CONTENT_BY_EMOJI.get(reaction.emoji);
    if (content === undefined) continue;
    const mine =
      viewerUserId !== null &&
      reaction.actor_type === "member" &&
      reaction.actor_id === viewerUserId;
    const member =
      reaction.actor_type === "member" ? membersByUserId.get(reaction.actor_id) : undefined;
    const actorName = mine
      ? null
      : member?.name?.trim() || member?.email?.trim() || reaction.actor_id;
    const existing = grouped.get(content);
    grouped.set(
      content,
      existing === undefined
        ? {
            content,
            count: 1,
            actors: actorName === null ? [] : [actorName],
            viewerHasReacted: mine,
          }
        : {
            ...existing,
            count: existing.count + 1,
            actors: actorName === null ? existing.actors : [...existing.actors, actorName],
            viewerHasReacted: existing.viewerHasReacted || mine,
          },
    );
  }
  return [...grouped.values()];
}

function toSummary(
  issue: MulticaApi.MulticaIssue,
  appOrigin: string,
  workspaceSlug: string,
  membersByUserId: ReadonlyMap<string, MulticaApi.MulticaMember>,
  catalogByKey?: ReadonlyMap<string, MulticaApi.MulticaStatus>,
  commentCount = 0,
): TrackerIssueSummary {
  const state = toIssueState(issue.status, issue.status_name, issue.status_category, catalogByKey);
  const assignee = actorFor(issue.assignee_type, issue.assignee_id, membersByUserId);
  return {
    key: issue.identifier,
    displayKey: issue.identifier,
    title: issue.title,
    url: multicaIssueUrl(appOrigin, workspaceSlug, issue.identifier),
    author: actorFor(issue.creator_type, issue.creator_id, membersByUserId),
    state,
    createdAt: iso(issue.created_at),
    updatedAt: iso(issue.updated_at),
    closedAt: state.category === "closed" ? iso(issue.updated_at) : null,
    assignees: assignee === null ? [] : [assignee],
    labels: (issue.labels ?? []).map((label) => ({
      name: label.name,
      color: label.color?.replace(/^#/u, "") ?? null,
    })),
    commentCount,
  };
}

function toComment(
  comment: MulticaApi.MulticaComment,
  viewerUserId: string | null,
  membersByUserId: ReadonlyMap<string, MulticaApi.MulticaMember>,
): IssueComment {
  return {
    id: comment.id,
    author: actorFor(comment.author_type, comment.author_id, membersByUserId),
    body: comment.content,
    createdAt: iso(comment.created_at),
    url: null,
    reactions: toReactions(comment.reactions, viewerUserId, membersByUserId),
  };
}

function findMemberByAssignee(
  members: ReadonlyArray<MulticaApi.MulticaMember>,
  assignee: string,
): MulticaApi.MulticaMember | undefined {
  const needle = assignee.trim().toLowerCase();
  return members.find(
    (member) =>
      member.user_id.toLowerCase() === needle ||
      member.email.trim().toLowerCase() === needle ||
      member.name.trim().toLowerCase() === needle,
  );
}

function hasAllLabels(issue: MulticaApi.MulticaIssue, requiredLabelIds: ReadonlyArray<string>) {
  const present = new Set((issue.labels ?? []).map((label) => label.id));
  return requiredLabelIds.every((id) => present.has(id));
}

export const make = Effect.gen(function* () {
  const api = yield* MulticaApi.MulticaApi;

  const resolveWorkspace = Effect.fn("MulticaIssueTracker.resolveWorkspace")(function* (
    operation: string,
    scope: string,
  ) {
    const workspaces = yield* api.listWorkspaces();
    const needle = scope.trim().toLowerCase();
    const found = workspaces.find(
      (workspace) =>
        workspace.slug.toLowerCase() === needle || workspace.id.toLowerCase() === needle,
    );
    if (found === undefined) {
      return yield* MulticaApi.fail(
        operation,
        "not-found",
        `Multica workspace "${scope}" was not found for this account.`,
      );
    }
    return found;
  });

  const membersMapFor = (workspaceId: string) =>
    api.listMembers(workspaceId).pipe(
      Effect.map((members) => new Map(members.map((member) => [member.user_id, member] as const))),
      Effect.orElseSucceed(() => new Map<string, MulticaApi.MulticaMember>()),
    );

  const statusesMapFor = (workspaceId: string) =>
    api.listStatuses(workspaceId).pipe(
      Effect.map((statuses) => ({
        list: statuses,
        byKey: new Map(statuses.map((status) => [status.key, status] as const)),
      })),
      Effect.orElseSucceed(() => ({
        list: [] as ReadonlyArray<MulticaApi.MulticaStatus>,
        byKey: new Map<string, MulticaApi.MulticaStatus>(),
      })),
    );

  const resolveLabelIds = Effect.fn("MulticaIssueTracker.resolveLabelIds")(function* (
    operation: string,
    workspaceId: string,
    names: ReadonlyArray<string>,
  ) {
    if (names.length === 0) return [] as string[];
    const labels = yield* api.listLabels(workspaceId);
    const byName = new Map(labels.map((label) => [label.name.trim().toLowerCase(), label.id]));
    const resolved: string[] = [];
    for (const raw of names) {
      const id = byName.get(raw.trim().toLowerCase());
      if (id === undefined) {
        return yield* MulticaApi.fail(
          operation,
          "failed",
          `Multica workspace has no label named "${raw}".`,
        );
      }
      if (!resolved.includes(id)) resolved.push(id);
    }
    return resolved;
  });

  const fetchIssuesPage = Effect.fn("MulticaIssueTracker.fetchIssuesPage")(function* (
    workspaceId: string,
    params: Readonly<Record<string, string | number | undefined>>,
    useQueryEndpoint: boolean,
  ) {
    const run = (query: Readonly<Record<string, string | number | undefined>>) => {
      if (!useQueryEndpoint) return api.listIssues(workspaceId, query);
      const body: Record<string, string> = {};
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) body[key] = String(value);
      }
      return api.queryIssues(workspaceId, body);
    };
    const page = yield* run(params);
    // Older Multica servers ignore `created_by_user_id`; fall back to `creator_id` rather than
    // exposing an unfiltered workspace listing as authored issues.
    const requestedCreatedBy = params["created_by_user_id"];
    if (typeof requestedCreatedBy === "string" && page.createdByUserId !== requestedCreatedBy) {
      const { created_by_user_id: _, ...rest } = params;
      return yield* run({ ...rest, creator_id: requestedCreatedBy });
    }
    return page;
  });

  const tracker: StandaloneIssueTrackerApi & {
    readonly knownAppHosts: ReadonlySet<string>;
    readonly resolveSelfHostedIssueUrl: (
      url: URL,
    ) => Effect.Effect<ReturnType<typeof parseMulticaIssueUrl>>;
  } = {
    kind: MulticaApi.KIND,
    capabilities: CAPABILITIES,
    standalone: DESCRIPTOR,
    knownAppHosts: api.knownAppHosts,
    parseIssueUrl: (url) => parseMulticaIssueUrl(url, api.knownAppHosts),
    resolveSelfHostedIssueUrl: Effect.fn("MulticaIssueTracker.resolveSelfHostedIssueUrl")(
      function* (url) {
        const appOrigin = yield* api
          .resolveAppOrigin()
          .pipe(Effect.orElseSucceed(() => null as string | null));
        if (appOrigin === null) return null;
        const appHost = URL.parse(appOrigin)?.host;
        if (appHost === undefined) return null;
        return parseMulticaIssueUrl(url, [appHost]);
      },
    ),

    probeCredential: Effect.fn("MulticaIssueTracker.probeCredential")(function* (credential) {
      const [me, workspaces, appOrigin] = yield* Effect.all(
        [api.getMe(credential), api.listWorkspaces(credential), api.resolveAppOrigin(credential)],
        { concurrency: 3 },
      );
      const rawHost = URL.parse(appOrigin)?.host;
      const appHost = rawHost === undefined ? undefined : canonicalMulticaAppHost(rawHost);
      return {
        account: me.name.trim() || me.email.trim() || me.id,
        ...(appHost === undefined ? {} : { workspace: appHost }),
        scopes: workspaces.map((workspace) => ({
          key: workspace.slug,
          name: workspace.name,
        })),
      };
    }),

    getViewer: () => api.getMe().pipe(Effect.map(userToLogin)),

    listIssues: Effect.fn("MulticaIssueTracker.listIssues")(function* (input) {
      const workspace = yield* resolveWorkspace("listIssues", input.scope);
      const [appOrigin, membersByUserId, statuses, viewer, labels, subscribedIds] =
        yield* Effect.all(
          [
            api.resolveAppOrigin(),
            membersMapFor(workspace.id),
            statusesMapFor(workspace.id),
            input.involvement === "assigned" || input.involvement === "authored"
              ? api.getMe()
              : Effect.succeed<MulticaApi.MulticaUser | null>(null),
            input.labels !== undefined && input.labels.length > 0
              ? api.listLabels(workspace.id)
              : Effect.succeed<ReadonlyArray<MulticaApi.MulticaLabel>>([]),
            input.involvement === "mentioned"
              ? api.listSubscribedIssueIds(workspace.id)
              : Effect.succeed<ReadonlyArray<string> | null>(null),
          ],
          { concurrency: 6 },
        );

      // Multica has no "mentioned me" filter; subscribed issues (`GET /api/issues/subscribed`)
      // match Linear's subscribers and Jira's watchers.
      if (subscribedIds !== null && subscribedIds.length === 0) {
        return { items: [], nextCursor: null };
      }

      const requiredLabelIds: string[] = [];
      if (input.labels !== undefined && input.labels.length > 0) {
        const byName = new Map(labels.map((label) => [label.name.trim().toLowerCase(), label.id]));
        for (const label of input.labels) {
          const id = byName.get(label.trim().toLowerCase());
          if (id === undefined) return { items: [], nextCursor: null };
          if (!requiredLabelIds.includes(id)) requiredLabelIds.push(id);
        }
      }

      let assigneeId: string | undefined;
      if (input.assignee !== undefined) {
        const member = findMemberByAssignee([...membersByUserId.values()], input.assignee);
        if (member === undefined) return { items: [], nextCursor: null };
        assigneeId = member.user_id;
      }

      // Intersect `involvement: "assigned"` with an explicit `assignee` filter.
      if (input.involvement === "assigned" && viewer !== null) {
        if (assigneeId !== undefined && assigneeId !== viewer.id) {
          return { items: [], nextCursor: null };
        }
        assigneeId = viewer.id;
      }

      const startOffset =
        input.cursor !== undefined && /^\d+$/u.test(input.cursor) ? Number(input.cursor) : 0;

      const statusCategories =
        input.state === "open"
          ? "unstarted,started"
          : input.state === "closed"
            ? "done,closed"
            : undefined;

      const useQueryEndpoint = subscribedIds !== null;
      const baseQuery: Record<string, string | number | undefined> = {
        status_categories: statusCategories,
        q: input.query?.trim() || undefined,
        // Multica `label_ids` uses SQL ANY (OR semantics), so pass one label server-side and
        // intersect any additional required labels below.
        label_ids: requiredLabelIds[0],
        sort: input.sort === "created" ? "created_at" : "updated_at",
        direction: "desc",
        ...(input.involvement === "authored" && viewer !== null
          ? { created_by_user_id: viewer.id }
          : {}),
        ...(assigneeId !== undefined ? { assignee_id: assigneeId } : {}),
        ...(subscribedIds !== null ? { ids: subscribedIds.join(",") } : {}),
      };

      if (requiredLabelIds.length <= 1) {
        const page = yield* fetchIssuesPage(
          workspace.id,
          { ...baseQuery, limit: input.limit, offset: startOffset },
          useQueryEndpoint,
        );
        const nextOffset = startOffset + page.issues.length;
        const hasMore = page.issues.length > 0 && nextOffset < page.total;
        return {
          items: page.issues.map((issue) =>
            toSummary(issue, appOrigin, workspace.slug, membersByUserId, statuses.byKey),
          ),
          nextCursor: hasMore ? String(nextOffset) : null,
        };
      }

      // Multi-label AND intersection: scan server pages and advance offset past the last
      // inspected row so pagination never skips or duplicates matches.
      const matched: MulticaApi.MulticaIssue[] = [];
      let serverOffset = startOffset;
      let hasMore = false;
      const pageSize = Math.max(input.limit, MULTI_LABEL_SCAN_PAGE_SIZE);
      for (
        let step = 0;
        step < MULTI_LABEL_SCAN_MAX_PAGES && matched.length < input.limit;
        step++
      ) {
        const page = yield* fetchIssuesPage(
          workspace.id,
          { ...baseQuery, limit: pageSize, offset: serverOffset },
          useQueryEndpoint,
        );
        if (page.issues.length === 0) {
          hasMore = false;
          break;
        }
        let consumed = 0;
        for (const issue of page.issues) {
          consumed += 1;
          if (hasAllLabels(issue, requiredLabelIds)) {
            matched.push(issue);
            if (matched.length >= input.limit) break;
          }
        }
        serverOffset += consumed;
        hasMore = serverOffset < page.total;
        if (!hasMore) break;
      }

      return {
        items: matched.map((issue) =>
          toSummary(issue, appOrigin, workspace.slug, membersByUserId, statuses.byKey),
        ),
        nextCursor: hasMore ? String(serverOffset) : null,
      };
    }),

    getIssueSummaries: Effect.fn("MulticaIssueTracker.getIssueSummaries")(function* (input) {
      const workspace = yield* resolveWorkspace("getIssueSummaries", input.scope);
      const [appOrigin, membersByUserId, statuses] = yield* Effect.all(
        [api.resolveAppOrigin(), membersMapFor(workspace.id), statusesMapFor(workspace.id)],
        { concurrency: 3 },
      );
      const results = yield* Effect.forEach(
        input.keys,
        (key) => {
          const normalized = normalizeIdentifier(key);
          if (normalized === null) return Effect.succeed<TrackerIssueSummary | null>(null);
          return api.getIssue(workspace.id, normalized).pipe(
            Effect.map((issue) =>
              toSummary(issue, appOrigin, workspace.slug, membersByUserId, statuses.byKey),
            ),
            Effect.catchIf(
              (error) => error.reason === "not-found",
              () => Effect.succeed<TrackerIssueSummary | null>(null),
            ),
          );
        },
        { concurrency: 4 },
      );
      return results.filter((item): item is TrackerIssueSummary => item !== null);
    }),

    getIssue: Effect.fn("MulticaIssueTracker.getIssue")(function* (input) {
      const normalized = normalizeIdentifier(input.key);
      if (normalized === null) {
        return yield* MulticaApi.fail(
          "getIssue",
          "not-found",
          `Invalid Multica issue key "${input.key}".`,
        );
      }
      const workspace = yield* resolveWorkspace("getIssue", input.scope);
      const [issue, appOrigin, membersByUserId, statuses, viewer] = yield* Effect.all(
        [
          api.getIssue(workspace.id, normalized),
          api.resolveAppOrigin(),
          membersMapFor(workspace.id),
          statusesMapFor(workspace.id),
          api.getMe().pipe(Effect.orElseSucceed(() => null)),
        ],
        { concurrency: 5 },
      );
      const commentsResult = yield* api.listComments(workspace.id, issue.id).pipe(
        Effect.map((comments) => ({ comments, unavailable: false })),
        Effect.orElseSucceed(() => ({
          comments: [] as ReadonlyArray<MulticaApi.MulticaComment>,
          unavailable: true,
        })),
      );
      const liveComments = commentsResult.comments.filter((comment) => comment.deleted_at == null);
      const summary = toSummary(
        issue,
        appOrigin,
        workspace.slug,
        membersByUserId,
        statuses.byKey,
        liveComments.length,
      );
      const states = statuses.list.length > 0 ? toStates(statuses.list) : [summary.state];
      return {
        ...summary,
        body: issue.description ?? "",
        viewer: viewer === null ? null : userToLogin(viewer),
        viewerPermissions: VIEWER_PERMISSIONS,
        states,
        ...(input.brief
          ? {}
          : { reactions: toReactions(issue.reactions, viewer?.id ?? null, membersByUserId) }),
        comments: liveComments.map((comment) =>
          toComment(comment, viewer?.id ?? null, membersByUserId),
        ),
        commentsCursor: null,
        ...(commentsResult.unavailable ? { commentsUnavailable: true } : {}),
        events: [],
        linkedPullRequests: [],
      };
    }),

    getIssueLink: Effect.fn("MulticaIssueTracker.getIssueLink")(function* (input) {
      const normalized = normalizeIdentifier(input.key);
      if (normalized === null) {
        return yield* MulticaApi.fail(
          "getIssueLink",
          "not-found",
          `Invalid Multica issue key "${input.key}".`,
        );
      }
      const workspace = yield* resolveWorkspace("getIssueLink", input.scope);
      const [issue, appOrigin] = yield* Effect.all(
        [api.getIssue(workspace.id, normalized), api.resolveAppOrigin()],
        { concurrency: 2 },
      );
      return {
        title: issue.title,
        url: multicaIssueUrl(appOrigin, workspace.slug, issue.identifier),
        displayKey: issue.identifier,
      };
    }),

    getComments: () => Effect.succeed({ comments: [], nextCursor: null }),

    create: Effect.fn("MulticaIssueTracker.create")(function* (input) {
      if (input.assignees.length > 1) {
        return yield* MulticaApi.fail(
          "create",
          "failed",
          "Multica supports only one assignee per issue.",
        );
      }
      const workspace = yield* resolveWorkspace("create", input.scope);
      const [appOrigin, labelIds, members] = yield* Effect.all(
        [
          api.resolveAppOrigin(),
          resolveLabelIds("create", workspace.id, input.labels),
          input.assignees.length > 0
            ? api.listMembers(workspace.id)
            : Effect.succeed<ReadonlyArray<MulticaApi.MulticaMember>>([]),
        ],
        { concurrency: 3 },
      );

      let assigneeType: string | undefined;
      let assigneeId: string | undefined;
      const firstAssignee = input.assignees[0];
      if (firstAssignee !== undefined) {
        const member = findMemberByAssignee(members, firstAssignee);
        if (member === undefined) {
          return yield* MulticaApi.fail(
            "create",
            "failed",
            `Multica workspace has no member matching "${firstAssignee}".`,
          );
        }
        assigneeType = "member";
        assigneeId = member.user_id;
      }

      const created = yield* api.createIssue(workspace.id, {
        title: input.title,
        ...(input.body.length > 0 ? { description: input.body } : {}),
        ...(assigneeType !== undefined
          ? { assignee_type: assigneeType, assignee_id: assigneeId }
          : {}),
        ...(labelIds.length > 0 ? { label_ids: labelIds } : {}),
      });
      return {
        key: created.identifier,
        displayKey: created.identifier,
        url: multicaIssueUrl(appOrigin, workspace.slug, created.identifier),
      };
    }),

    comment: Effect.fn("MulticaIssueTracker.comment")(function* (input) {
      const normalized = normalizeIdentifier(input.key);
      if (normalized === null) {
        return yield* MulticaApi.fail(
          "comment",
          "not-found",
          `Invalid Multica issue key "${input.key}".`,
        );
      }
      const workspace = yield* resolveWorkspace("comment", input.scope);
      const issue = yield* api.getIssue(workspace.id, normalized);
      yield* api.createComment(workspace.id, issue.id, input.body);
    }),

    update: Effect.fn("MulticaIssueTracker.update")(function* (input) {
      if (input.assignees !== undefined && input.assignees.length > 1) {
        return yield* MulticaApi.fail(
          "update",
          "failed",
          "Multica supports only one assignee per issue.",
        );
      }
      const normalized = normalizeIdentifier(input.key);
      if (normalized === null) {
        return yield* MulticaApi.fail(
          "update",
          "not-found",
          `Invalid Multica issue key "${input.key}".`,
        );
      }
      const workspace = yield* resolveWorkspace("update", input.scope);
      const issue = yield* api.getIssue(workspace.id, normalized);

      const patch: {
        title?: string;
        description?: string;
        assignee_type?: string | null;
        assignee_id?: string | null;
      } = {};
      if (input.title !== undefined) patch.title = input.title;
      if (input.body !== undefined) patch.description = input.body;
      if (input.assignees !== undefined) {
        const first = input.assignees[0];
        if (first === undefined) {
          patch.assignee_type = null;
          patch.assignee_id = null;
        } else {
          const members = yield* api.listMembers(workspace.id);
          const member = findMemberByAssignee(members, first);
          if (member === undefined) {
            return yield* MulticaApi.fail(
              "update",
              "failed",
              `Multica workspace has no member matching "${first}".`,
            );
          }
          patch.assignee_type = "member";
          patch.assignee_id = member.user_id;
        }
      }
      if (Object.keys(patch).length > 0) {
        yield* api.updateIssue(workspace.id, issue.id, patch);
      }

      if (input.labels !== undefined) {
        const desiredIds = new Set(yield* resolveLabelIds("update", workspace.id, input.labels));
        const currentIds = new Set((issue.labels ?? []).map((label) => label.id));
        for (const id of desiredIds) {
          if (!currentIds.has(id)) {
            yield* api.attachLabel(workspace.id, issue.id, id);
          }
        }
        for (const id of currentIds) {
          if (!desiredIds.has(id)) {
            yield* api.detachLabel(workspace.id, issue.id, id);
          }
        }
      }
    }),

    setState: Effect.fn("MulticaIssueTracker.setState")(function* (input) {
      const normalized = normalizeIdentifier(input.key);
      if (normalized === null) {
        return yield* MulticaApi.fail(
          "setState",
          "not-found",
          `Invalid Multica issue key "${input.key}".`,
        );
      }
      const workspace = yield* resolveWorkspace("setState", input.scope);
      const [issue, statuses] = yield* Effect.all(
        [api.getIssue(workspace.id, normalized), api.listStatuses(workspace.id)],
        { concurrency: 2 },
      );
      const needle = input.state.trim().toLowerCase();
      const matched = statuses.find(
        (status) =>
          status.archived_at == null &&
          (status.name.trim().toLowerCase() === needle || status.key.toLowerCase() === needle),
      );
      if (matched === undefined) {
        return yield* MulticaApi.fail(
          "setState",
          "failed",
          `Multica workspace "${workspace.slug}" has no active status named "${input.state}".`,
        );
      }
      yield* api.updateIssue(workspace.id, issue.id, { status: matched.key });
    }),

    setReaction: Effect.fn("MulticaIssueTracker.setReaction")(function* (input) {
      const normalized = normalizeIdentifier(input.key);
      if (normalized === null) {
        return yield* MulticaApi.fail(
          "setReaction",
          "not-found",
          `Invalid Multica issue key "${input.key}".`,
        );
      }
      const workspace = yield* resolveWorkspace("setReaction", input.scope);
      const emoji = EMOJI_BY_CONTENT[input.content];
      const issue = yield* api.getIssue(workspace.id, normalized);
      if (input.subjectId !== undefined) {
        const comments = yield* api.listComments(workspace.id, issue.id, {
          summary: true,
          compact: true,
        });
        const ownsComment = comments.some(
          (comment) => comment.id === input.subjectId && comment.deleted_at == null,
        );
        if (!ownsComment) {
          return yield* MulticaApi.fail(
            "setReaction",
            "not-found",
            `Comment "${input.subjectId}" was not found on issue ${issue.identifier}.`,
          );
        }
        yield* api.setCommentReaction(workspace.id, input.subjectId, emoji, input.reacted);
        return;
      }
      yield* api.setIssueReaction(workspace.id, issue.id, emoji, input.reacted);
    }),

    listCandidates: Effect.fn("MulticaIssueTracker.listCandidates")(function* (input) {
      const workspace = yield* resolveWorkspace("listCandidates", input.scope);
      const [labels, members] = yield* Effect.all(
        [api.listLabels(workspace.id), api.listMembers(workspace.id)],
        { concurrency: 2 },
      );
      return {
        labels: labels.map((label) => ({
          name: label.name,
          color: label.color?.replace(/^#/u, "") ?? null,
          description: label.description ?? null,
        })),
        assignees: members.map((member) => ({
          ...memberToActor(member),
          id: member.user_id,
        })),
        truncated: false,
      };
    }),
  };

  return tracker;
});
