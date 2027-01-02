import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type {
  IssueTrackerCredential,
  StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import {
  MULTICA_CLOUD_API_ORIGIN,
  MULTICA_CLOUD_APP_ORIGIN,
  MULTICA_HOST,
  normalizeMulticaServerOrigin,
  parseMulticaIssueUrl,
} from "../shared/issueUrl.ts";
import * as MulticaApi from "./MulticaApi.ts";
import * as MulticaIssueTracker from "./MulticaIssueTracker.ts";

const CLOUD_STORED: IssueTrackerCredential = {
  token: "mul_test_token_12345",
  fields: { server: "api.multica.ai" },
};

const SELF_HOSTED_STORED: IssueTrackerCredential = {
  token: "mul_self_hosted_67890",
  fields: { server: "https://api.multica.internal" },
};

const WS_ACME = {
  id: "ws-uuid-acme",
  name: "Acme Engineering",
  slug: "acme",
  issue_prefix: "ACM",
};

const USER_PATRICK = {
  id: "user-patrick",
  name: "Patrick",
  email: "patrick@acme.test",
  avatar_url: "https://avatars.test/patrick",
};

const MEMBER_PATRICK = {
  id: "mem-1",
  user_id: "user-patrick",
  role: "owner",
  name: "Patrick",
  email: "patrick@acme.test",
  avatar_url: "https://avatars.test/patrick",
};

const MEMBER_ALEX = {
  id: "mem-2",
  user_id: "user-alex",
  role: "member",
  name: "Alex",
  email: "alex@acme.test",
  avatar_url: null,
};

/** Real Multica `WireCategory` payloads (7-value legacy enum) including custom statuses. */
const STATUSES = [
  { id: "st-0", key: "triage", name: "Triage", category: "todo", position: 0, archived_at: null },
  { id: "st-1", key: "todo", name: "Todo", category: "todo", position: 1, archived_at: null },
  {
    id: "st-2",
    key: "in_progress",
    name: "In Progress",
    category: "in_progress",
    position: 2,
    archived_at: null,
  },
  {
    id: "st-3",
    key: "in_review",
    name: "In Review",
    category: "in_review",
    position: 3,
    archived_at: null,
  },
  { id: "st-4", key: "done", name: "Done", category: "done", position: 4, archived_at: null },
  {
    id: "st-5",
    key: "wont_fix",
    name: "Won't Fix",
    category: "cancelled",
    position: 5,
    archived_at: null,
  },
  {
    id: "st-6",
    key: "old_status",
    name: "Archived",
    category: "in_progress",
    position: 6,
    archived_at: "2026-01-01T00:00:00Z",
  },
];

const LABELS = [
  { id: "lbl-bug", name: "bug", description: "Something broken", color: "#ef4444" },
  { id: "lbl-feat", name: "feature", description: null, color: "#3b82f6" },
];

function makeIssue(identifier: string, overrides: Record<string, unknown> = {}) {
  const number = Number(identifier.split("-")[1] ?? "1");
  return {
    id: `issue-uuid-${number}`,
    workspace_id: WS_ACME.id,
    number,
    identifier,
    title: `Issue ${identifier}`,
    description: `Description for ${identifier}`,
    status: "in_progress",
    status_category: "in_progress",
    status_name: "",
    priority: "medium",
    assignee_type: "member",
    assignee_id: MEMBER_ALEX.user_id,
    creator_type: "member",
    creator_id: MEMBER_PATRICK.user_id,
    labels: [LABELS[0]],
    reactions: [],
    created_at: "2026-07-01T10:00:00Z",
    updated_at: "2026-07-02T12:00:00Z",
    ...overrides,
  };
}

interface Seen {
  readonly method: string;
  readonly origin: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly authorization: string | undefined;
  readonly workspaceId: string | undefined;
  readonly body: unknown;
}

interface MockResponse {
  readonly _mock: true;
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
}

const mock = (status: number, body?: unknown, headers?: Record<string, string>): MockResponse => ({
  _mock: true,
  status,
  body,
  ...(headers === undefined ? {} : { headers }),
});

function fakeMultica(
  answers: Record<string, (seen: Seen) => MockResponse | unknown>,
  stored: IssueTrackerCredential | null = CLOUD_STORED,
) {
  const requests: Seen[] = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const url = new URL(request.url);
        for (const [key, value] of request.urlParams.params) {
          if (typeof value === "string") url.searchParams.append(key, value);
        }
        const body = request.body;
        const seen: Seen = {
          method: request.method,
          origin: url.origin,
          path: url.pathname,
          query: url.searchParams,
          authorization: request.headers.authorization,
          workspaceId: request.headers["x-workspace-id"],
          body:
            body._tag === "Uint8Array" && body.body.length > 0
              ? JSON.parse(new TextDecoder().decode(body.body))
              : null,
        };
        requests.push(seen);
        const handler = answers[`${request.method} ${url.pathname}`];
        if (handler === undefined) {
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({ error: `Unexpected ${request.method} ${url.pathname}` }),
              {
                status: 404,
                headers: { "content-type": "application/json" },
              },
            ),
          );
        }
        const raw = handler(seen);
        const isMock =
          raw !== null &&
          typeof raw === "object" &&
          "_mock" in raw &&
          (raw as MockResponse)._mock === true;
        const status =
          isMock && typeof (raw as MockResponse).status === "number"
            ? (raw as MockResponse).status!
            : 200;
        const headers = {
          "content-type": "application/json",
          ...(isMock && (raw as MockResponse).headers ? (raw as MockResponse).headers : {}),
        };
        const payload = isMock ? (raw as MockResponse).body : raw;
        return HttpClientResponse.fromWeb(
          request,
          new Response(payload === undefined ? null : JSON.stringify(payload), { status, headers }),
        );
      }),
    ),
  );
  const host = Layer.succeed(
    IssueTrackerHost.IssueTrackerHost,
    IssueTrackerHost.IssueTrackerHost.of({
      credentials: {
        get: () => Effect.succeed(Option.fromNullishOr(stored)),
      },
    }),
  );
  const layer = MulticaApi.layer.pipe(Layer.provide(Layer.merge(http, host)));
  const run = <A, E>(fn: (tracker: StandaloneIssueTrackerApi) => Effect.Effect<A, E>) =>
    MulticaIssueTracker.make.pipe(Effect.flatMap(fn), Effect.provide(layer));
  return { requests, run };
}

describe("Multica issue URL & origin helpers", () => {
  it("normalizes cloud, self-hosted, and loopback server URLs", () => {
    expect(normalizeMulticaServerOrigin("api.multica.ai")).toBe(MULTICA_CLOUD_API_ORIGIN);
    expect(normalizeMulticaServerOrigin("multica.ai")).toBe(MULTICA_CLOUD_API_ORIGIN);
    expect(normalizeMulticaServerOrigin("https://www.multica.ai/acme")).toBe(
      MULTICA_CLOUD_API_ORIGIN,
    );
    expect(normalizeMulticaServerOrigin("https://api.example.com/")).toBe(
      "https://api.example.com",
    );
    expect(normalizeMulticaServerOrigin("http://localhost:8080")).toBe("http://localhost:8080");
    expect(normalizeMulticaServerOrigin("http://example.com")).toBeNull();
    expect(normalizeMulticaServerOrigin("not a url")).toBeNull();
  });

  it("parses Cloud (incl. www and digit-leading prefixes), restricts unconfigured hosts, and allows configured hosts", () => {
    expect(parseMulticaIssueUrl(new URL("https://multica.ai/acme/issues/ACM-42"))).toEqual({
      host: MULTICA_HOST,
      workspace: "multica.ai",
      scope: "acme",
      key: "ACM-42",
    });
    expect(parseMulticaIssueUrl(new URL("https://www.multica.ai/acme/issues/3D-12"))).toEqual({
      host: MULTICA_HOST,
      workspace: "multica.ai",
      scope: "acme",
      key: "3D-12",
    });
    // Unconfigured arbitrary hosts are rejected by default.
    expect(
      parseMulticaIssueUrl(new URL("https://app.internal.co/eng-team/issues/MUL-7/")),
    ).toBeNull();
    // Configured self-hosted hosts are accepted when explicitly supplied.
    expect(
      parseMulticaIssueUrl(new URL("https://app.internal.co/eng-team/issues/3d-7/"), [
        "app.internal.co",
      ]),
    ).toEqual({
      host: MULTICA_HOST,
      workspace: "app.internal.co",
      scope: "eng-team",
      key: "3D-7",
    });
    expect(parseMulticaIssueUrl(new URL("https://multica.ai/acme/issues/123"))).toBeNull();
    expect(parseMulticaIssueUrl(new URL("https://github.com/org/repo/issues/123"))).toBeNull();
  });
});

describe("MulticaIssueTracker", () => {
  it.effect(
    "probes Cloud credentials, exposes PAT docs helpUrl, and lists workspaces as scopes",
    () => {
      const { requests, run } = fakeMultica({
        "GET /api/me": () => USER_PATRICK,
        "GET /api/workspaces": () => [WS_ACME],
        "GET /api/config": () => ({}),
      });
      return Effect.gen(function* () {
        const result = yield* run((tracker) => {
          expect(tracker.standalone.credential.helpUrl).toBe("https://multica.ai/docs/auth-tokens");
          return tracker.probeCredential(CLOUD_STORED);
        });
        expect(result).toEqual({
          account: "Patrick",
          workspace: "multica.ai",
          scopes: [{ key: "acme", name: "Acme Engineering" }],
        });
        expect(requests[0]?.origin).toBe(MULTICA_CLOUD_API_ORIGIN);
        expect(requests[0]?.authorization).toBe("Bearer mul_test_token_12345");
      });
    },
  );

  it.effect(
    "recovers from transient /api/config failure without poisoning app origin cache and learns self-hosted URL host",
    () => {
      let configCalls = 0;
      const { run } = fakeMultica(
        {
          "GET /api/me": () => USER_PATRICK,
          "GET /api/workspaces": () => [WS_ACME],
          "GET /api/config": () => {
            configCalls += 1;
            return configCalls === 1
              ? mock(502, { error: "bad gateway" })
              : { daemon_app_url: "https://app.multica.internal" };
          },
        },
        SELF_HOSTED_STORED,
      );
      return Effect.gen(function* () {
        const result = yield* run((tracker) =>
          Effect.gen(function* () {
            const first = yield* tracker.probeCredential(SELF_HOSTED_STORED);
            expect(first.workspace).toBe("api.multica.internal");
            // Transient /api/config failure must NOT register the unverified fallback host.
            expect(
              tracker.parseIssueUrl(new URL("https://api.multica.internal/acme/issues/ACM-5")),
            ).toBeNull();
            const second = yield* tracker.probeCredential(SELF_HOSTED_STORED);
            expect(second.workspace).toBe("app.multica.internal");
            // Now that the self-hosted app host is known, parseIssueUrl accepts it and still rejects unrelated hosts.
            expect(
              tracker.parseIssueUrl(new URL("https://app.multica.internal/acme/issues/3D-5")),
            ).toEqual({
              host: MULTICA_HOST,
              workspace: "app.multica.internal",
              scope: "acme",
              key: "3D-5",
            });
            expect(
              tracker.parseIssueUrl(new URL("https://unrelated.example.com/acme/issues/ACM-5")),
            ).toBeNull();
            return second;
          }),
        );
        expect(result.workspace).toBe("app.multica.internal");
        expect(configCalls).toBe(2);
      });
    },
  );

  it.effect(
    "handles authored fallback, subscribed involvement, assigned+assignee intersection, and multi-label AND pagination",
    () => {
      const { requests, run } = fakeMultica({
        "GET /api/workspaces": () => [WS_ACME],
        "GET /api/config": () => ({}),
        "GET /api/workspaces/ws-uuid-acme/members": () => [MEMBER_PATRICK, MEMBER_ALEX],
        "GET /api/issue-statuses": () => ({ statuses: STATUSES }),
        "GET /api/me": () => USER_PATRICK,
        "GET /api/labels": () => ({ labels: LABELS }),
        "GET /api/issues/subscribed": () => ({ issue_ids: ["issue-uuid-10"] }),
        "POST /api/issues/query": () => ({
          issues: [makeIssue("ACM-10")],
          total: 1,
        }),
        "GET /api/issues": (seen) => {
          // Simulate older server ignoring created_by_user_id (omits created_by_user_id in response).
          if (seen.query.get("created_by_user_id") === USER_PATRICK.id) {
            return { issues: [makeIssue("ACM-999")], total: 1 };
          }
          if (seen.query.get("creator_id") === USER_PATRICK.id) {
            return { issues: [makeIssue("ACM-11")], total: 1 };
          }
          // Multi-label AND pagination test: 3 server rows, only row 0 and row 2 have BOTH labels.
          const offset = Number(seen.query.get("offset") ?? "0");
          const all = [
            makeIssue("ACM-1", { labels: [LABELS[0], LABELS[1]] }),
            makeIssue("ACM-2", { labels: [LABELS[0]] }),
            makeIssue("ACM-3", { labels: [LABELS[0], LABELS[1]] }),
          ];
          return { issues: all.slice(offset), total: all.length };
        },
      });
      return Effect.gen(function* () {
        // 1. Authored falls back to creator_id on older server.
        const authored = yield* run((tracker) =>
          tracker.listIssues({
            cwd: "/repo",
            host: MULTICA_HOST,
            scope: "acme",
            state: "open",
            involvement: "authored",
            viewer: "patrick@acme.test",
            limit: 10,
            sort: "created",
          }),
        );
        expect(authored.items.map((i) => i.key)).toEqual(["ACM-11"]);

        // 2. Mentioned uses GET /api/issues/subscribed + POST /api/issues/query.
        const mentioned = yield* run((tracker) =>
          tracker.listIssues({
            cwd: "/repo",
            host: MULTICA_HOST,
            scope: "acme",
            state: "all",
            involvement: "mentioned",
            viewer: "patrick@acme.test",
            limit: 10,
            sort: "updated",
          }),
        );
        expect(mentioned.items.map((i) => i.key)).toEqual(["ACM-10"]);
        expect(requests.some((r) => r.method === "POST" && r.path === "/api/issues/query")).toBe(
          true,
        );

        // 3. Assigned + different explicit assignee intersects to empty without querying /api/issues.
        const beforeCount = requests.length;
        const disjoint = yield* run((tracker) =>
          tracker.listIssues({
            cwd: "/repo",
            host: MULTICA_HOST,
            scope: "acme",
            state: "all",
            involvement: "assigned",
            viewer: "patrick@acme.test",
            assignee: "alex@acme.test",
            limit: 10,
            sort: "updated",
          }),
        );
        expect(disjoint).toEqual({ items: [], nextCursor: null });
        expect(requests.slice(beforeCount).some((r) => r.path === "/api/issues")).toBe(false);

        // 4. Multi-label AND filter with limit=1 paginates cleanly without skipping or duplicating.
        const page1 = yield* run((tracker) =>
          tracker.listIssues({
            cwd: "/repo",
            host: MULTICA_HOST,
            scope: "acme",
            state: "all",
            involvement: "all",
            labels: ["bug", "feature"],
            limit: 1,
            sort: "updated",
          }),
        );
        expect(page1.items.map((i) => i.key)).toEqual(["ACM-1"]);
        expect(page1.nextCursor).toBe("1");

        const page2 = yield* run((tracker) =>
          tracker.listIssues({
            cwd: "/repo",
            host: MULTICA_HOST,
            scope: "acme",
            state: "all",
            involvement: "all",
            labels: ["bug", "feature"],
            limit: 1,
            cursor: page1.nextCursor ?? undefined,
            sort: "updated",
          }),
        );
        expect(page2.items.map((i) => i.key)).toEqual(["ACM-3"]);
        expect(page2.nextCursor).toBeNull();
      });
    },
  );

  it.effect(
    "maps real WireCategory custom statuses (closed custom cancelled, unstarted custom todo), digit prefixes, reactions, and live comments",
    () => {
      const { run } = fakeMultica({
        "GET /api/workspaces": () => [WS_ACME],
        "GET /api/config": () => ({}),
        "GET /api/workspaces/ws-uuid-acme/members": () => [MEMBER_PATRICK, MEMBER_ALEX],
        "GET /api/issue-statuses": () => ({ statuses: STATUSES }),
        "GET /api/me": () => USER_PATRICK,
        "GET /api/issues/3D-12": () =>
          makeIssue("3D-12", {
            status: "wont_fix",
            status_category: "cancelled",
            status_name: "Won't Fix",
            reactions: [
              { id: "r1", actor_type: "member", actor_id: "user-patrick", emoji: "👍" },
              { id: "r2", actor_type: "member", actor_id: "user-alex", emoji: "👍" },
            ],
          }),
        "GET /api/issues/issue-uuid-12/comments": () => [
          {
            id: "c-1",
            issue_id: "issue-uuid-12",
            author_type: "member",
            author_id: "user-alex",
            content: "Looks good",
            reactions: [{ id: "rc1", actor_type: "member", actor_id: "user-patrick", emoji: "🚀" }],
            created_at: "2026-07-02T13:00:00Z",
            deleted_at: null,
          },
          {
            id: "c-2",
            issue_id: "issue-uuid-12",
            author_type: "member",
            author_id: "user-alex",
            content: "",
            reactions: [],
            created_at: "2026-07-02T13:05:00Z",
            deleted_at: "2026-07-02T13:06:00Z",
          },
        ],
      });
      return Effect.gen(function* () {
        const detail = yield* run((tracker) =>
          tracker.getIssue({ cwd: "/repo", host: MULTICA_HOST, scope: "acme", key: "3d-12" }),
        );
        expect(detail.key).toBe("3D-12");
        expect(detail.state).toEqual({
          category: "closed",
          name: "Won't Fix",
          closeReason: "canceled",
        });
        // Custom unstarted "Triage" sorts before "In Progress", and custom cancelled "Won't Fix" is closed.
        expect(detail.states.map((s) => s.name)).toEqual([
          "Triage",
          "Todo",
          "In Progress",
          "In Review",
          "Done",
          "Won't Fix",
        ]);
        expect(detail.states.find((s) => s.name === "Won't Fix")).toEqual({
          category: "closed",
          name: "Won't Fix",
          closeReason: "canceled",
        });
        expect(detail.comments).toHaveLength(1);
        expect(detail.reactions).toEqual([
          { content: "thumbs-up", count: 2, actors: ["Alex"], viewerHasReacted: true },
        ]);
      });
    },
  );

  it.effect(
    "creates, comments, updates, transitions state, verifies comment ownership on reactions, and rejects multiple assignees",
    () => {
      const { requests, run } = fakeMultica({
        "GET /api/workspaces": () => [WS_ACME],
        "GET /api/config": () => ({}),
        "GET /api/labels": () => ({ labels: LABELS }),
        "GET /api/workspaces/ws-uuid-acme/members": () => [MEMBER_PATRICK, MEMBER_ALEX],
        "GET /api/issue-statuses": () => ({ statuses: STATUSES }),
        "POST /api/issues": () => makeIssue("ACM-99"),
        "GET /api/issues/ACM-99": () => makeIssue("ACM-99", { labels: [LABELS[0]] }),
        "GET /api/issues/issue-uuid-99/comments": () => [
          {
            id: "c-new",
            issue_id: "issue-uuid-99",
            author_type: "member",
            author_id: "user-patrick",
            content: "Shipped",
            created_at: "2026-07-03T00:00:00Z",
            deleted_at: null,
          },
        ],
        "POST /api/issues/issue-uuid-99/comments": () => ({
          id: "c-new",
          issue_id: "issue-uuid-99",
          author_type: "member",
          author_id: "user-patrick",
          content: "Shipped",
          created_at: "2026-07-03T00:00:00Z",
        }),
        "PUT /api/issues/issue-uuid-99": () => makeIssue("ACM-99", { status: "done" }),
        "POST /api/issues/issue-uuid-99/labels": () => ({ labels: [LABELS[1]] }),
        "DELETE /api/issues/issue-uuid-99/labels/lbl-bug": () => ({ labels: [] }),
        "POST /api/issues/issue-uuid-99/reactions": () => ({ id: "rx-1" }),
        "DELETE /api/comments/c-new/reactions": () => ({}),
      });
      return Effect.gen(function* () {
        const multiCreateErr = yield* Effect.flip(
          run((tracker) =>
            tracker.create!({
              cwd: "/repo",
              host: MULTICA_HOST,
              scope: "acme",
              title: "Too many",
              body: "",
              labels: [],
              assignees: ["patrick@acme.test", "alex@acme.test"],
            }),
          ),
        );
        expect(multiCreateErr.reason).toBe("failed");

        const multiUpdateErr = yield* Effect.flip(
          run((tracker) =>
            tracker.update!({
              cwd: "/repo",
              host: MULTICA_HOST,
              scope: "acme",
              key: "ACM-99",
              assignees: ["patrick@acme.test", "alex@acme.test"],
            }),
          ),
        );
        expect(multiUpdateErr.reason).toBe("failed");

        const created = yield* run((tracker) =>
          tracker.create!({
            cwd: "/repo",
            host: MULTICA_HOST,
            scope: "acme",
            title: "New issue",
            body: "Details",
            labels: ["bug"],
            assignees: ["alex@acme.test"],
          }),
        );
        expect(created).toEqual({
          key: "ACM-99",
          displayKey: "ACM-99",
          url: `${MULTICA_CLOUD_APP_ORIGIN}/acme/issues/ACM-99`,
        });

        yield* run((tracker) =>
          tracker.comment!({
            cwd: "/repo",
            host: MULTICA_HOST,
            scope: "acme",
            key: "ACM-99",
            body: "Shipped",
          }),
        );
        yield* run((tracker) =>
          tracker.update!({
            cwd: "/repo",
            host: MULTICA_HOST,
            scope: "acme",
            key: "ACM-99",
            title: "Renamed",
            labels: ["feature"],
            assignees: [],
          }),
        );
        yield* run((tracker) =>
          tracker.setState!({
            cwd: "/repo",
            host: MULTICA_HOST,
            scope: "acme",
            key: "ACM-99",
            state: "Done",
          }),
        );
        yield* run((tracker) =>
          tracker.setReaction!({
            cwd: "/repo",
            host: MULTICA_HOST,
            scope: "acme",
            key: "ACM-99",
            content: "thumbs-up",
            reacted: true,
          }),
        );
        yield* run((tracker) =>
          tracker.setReaction!({
            cwd: "/repo",
            host: MULTICA_HOST,
            scope: "acme",
            key: "ACM-99",
            subjectId: "c-new",
            content: "rocket",
            reacted: false,
          }),
        );

        expect(
          requests.some(
            (r) => r.method === "POST" && r.path === "/api/issues/issue-uuid-99/comments",
          ),
        ).toBe(true);
        expect(
          requests.some(
            (r) => r.method === "POST" && r.path === "/api/issues/issue-uuid-99/labels",
          ),
        ).toBe(true);
        expect(
          requests.some(
            (r) => r.method === "DELETE" && r.path === "/api/issues/issue-uuid-99/labels/lbl-bug",
          ),
        ).toBe(true);
        const updateReq = requests.find(
          (r) =>
            r.method === "PUT" &&
            r.path === "/api/issues/issue-uuid-99" &&
            typeof r.body === "object" &&
            r.body !== null &&
            "title" in r.body,
        );
        expect(updateReq?.body).toEqual({
          title: "Renamed",
          assignee_type: null,
          assignee_id: null,
        });
        const stateReq = requests.find(
          (r) =>
            r.method === "PUT" &&
            r.path === "/api/issues/issue-uuid-99" &&
            typeof r.body === "object" &&
            r.body !== null &&
            "status" in r.body,
        );
        expect(stateReq?.body).toEqual({ status: "done" });
        expect(
          requests.some(
            (r) => r.method === "POST" && r.path === "/api/issues/issue-uuid-99/reactions",
          ),
        ).toBe(true);
        const commentOwnershipReq = requests.find(
          (r) => r.method === "GET" && r.path === "/api/issues/issue-uuid-99/comments",
        );
        expect(commentOwnershipReq?.query.get("summary")).toBe("true");
        expect(commentOwnershipReq?.query.get("compact")).toBe("true");

        const unknownStateErr = yield* Effect.flip(
          run((tracker) =>
            tracker.setState!({
              cwd: "/repo",
              host: MULTICA_HOST,
              scope: "acme",
              key: "ACM-99",
              state: "Nonexistent",
            }),
          ),
        );
        expect(unknownStateErr.reason).toBe("failed");

        // Foreign / non-existent comment id is refused without mutating /api/comments/{id}/reactions.
        const foreignCommentErr = yield* Effect.flip(
          run((tracker) =>
            tracker.setReaction!({
              cwd: "/repo",
              host: MULTICA_HOST,
              scope: "acme",
              key: "ACM-99",
              subjectId: "c-other-issue",
              content: "rocket",
              reacted: true,
            }),
          ),
        );
        expect(foreignCommentErr.reason).toBe("not-found");
        expect(requests.some((r) => r.path === "/api/comments/c-other-issue/reactions")).toBe(
          false,
        );
      });
    },
  );

  it.effect(
    "maps HTTP 401 to unauthenticated, 403 to failed, 404 to not-found, and 429 to rate-limited",
    () => {
      const authFail = fakeMultica({
        "GET /api/me": () => mock(401, { error: "invalid token" }),
        "GET /api/workspaces": () => mock(401, { error: "invalid token" }),
        "GET /api/config": () => ({}),
      });
      const forbidden = fakeMultica({
        "GET /api/workspaces": () => [WS_ACME],
        "GET /api/issues/ACM-1": () => mock(403, { error: "guest cannot edit issues" }),
      });
      const rateLimited = fakeMultica({
        "GET /api/me": () =>
          mock(429, { error: "Rate limit exceeded", code: "RATELIMITED" }, { "retry-after": "30" }),
      });

      const notFound = fakeMultica({
        "GET /api/workspaces": () => [WS_ACME],
        "GET /api/config": () => ({}),
        "GET /api/workspaces/ws-uuid-acme/members": () => [],
        "GET /api/issue-statuses": () => ({ statuses: STATUSES }),
        "GET /api/me": () => USER_PATRICK,
        "GET /api/issues/ACM-404": () => mock(404, { error: "issue not found" }),
      });
      const invalidUrl = fakeMultica({});

      return Effect.gen(function* () {
        const err401 = yield* Effect.flip(
          authFail.run((tracker) => tracker.probeCredential(CLOUD_STORED)),
        );
        expect(err401.reason).toBe("unauthenticated");

        const err403 = yield* Effect.flip(
          forbidden.run((tracker) =>
            tracker.comment!({
              cwd: "/repo",
              host: MULTICA_HOST,
              scope: "acme",
              key: "ACM-1",
              body: "Hi",
            }),
          ),
        );
        expect(err403.reason).toBe("failed");
        expect(err403.detail).toContain("guest cannot edit issues");

        const err404 = yield* Effect.flip(
          notFound.run((tracker) =>
            tracker.getIssue({ cwd: "/repo", host: MULTICA_HOST, scope: "acme", key: "ACM-404" }),
          ),
        );
        expect(err404.reason).toBe("not-found");

        const err429 = yield* Effect.flip(
          rateLimited.run((tracker) => tracker.getViewer({ cwd: "/repo", host: MULTICA_HOST })),
        );
        expect(err429.reason).toBe("rate-limited");
        expect(err429.retryAt).toBeDefined();

        const errUrl = yield* Effect.flip(
          invalidUrl.run((tracker) =>
            tracker.probeCredential({
              token: "mul_abc",
              fields: { server: "http://insecure.example" },
            }),
          ),
        );
        expect(errUrl.reason).toBe("unauthenticated");
        expect(invalidUrl.requests).toHaveLength(0);
      });
    },
  );
});
