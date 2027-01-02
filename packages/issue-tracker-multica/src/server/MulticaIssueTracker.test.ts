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

const STATUSES = [
  { id: "st-1", key: "todo", name: "Todo", category: "unstarted", position: 1, archived_at: null },
  {
    id: "st-2",
    key: "in_progress",
    name: "In Progress",
    category: "started",
    position: 2,
    archived_at: null,
  },
  { id: "st-3", key: "done", name: "Done", category: "done", position: 3, archived_at: null },
  {
    id: "st-4",
    key: "cancelled",
    name: "Cancelled",
    category: "closed",
    position: 4,
    archived_at: null,
  },
  {
    id: "st-5",
    key: "old_status",
    name: "Archived",
    category: "started",
    position: 5,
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
    status_category: "started",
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
    expect(normalizeMulticaServerOrigin("https://multica.ai/acme")).toBe(MULTICA_CLOUD_API_ORIGIN);
    expect(normalizeMulticaServerOrigin("https://api.example.com/")).toBe(
      "https://api.example.com",
    );
    expect(normalizeMulticaServerOrigin("http://localhost:8080")).toBe("http://localhost:8080");
    expect(normalizeMulticaServerOrigin("http://example.com")).toBeNull();
    expect(normalizeMulticaServerOrigin("not a url")).toBeNull();
  });

  it("parses cloud and self-hosted Multica issue URLs", () => {
    expect(parseMulticaIssueUrl(new URL("https://multica.ai/acme/issues/ACM-42"))).toEqual({
      host: MULTICA_HOST,
      workspace: "multica.ai",
      scope: "acme",
      key: "ACM-42",
    });
    expect(parseMulticaIssueUrl(new URL("https://app.internal.co/eng-team/issues/mul-7/"))).toEqual(
      {
        host: MULTICA_HOST,
        workspace: "app.internal.co",
        scope: "eng-team",
        key: "MUL-7",
      },
    );
    expect(parseMulticaIssueUrl(new URL("https://multica.ai/acme/issues/123"))).toBeNull();
    expect(parseMulticaIssueUrl(new URL("https://github.com/org/repo/issues/123"))).toBeNull();
    expect(parseMulticaIssueUrl(new URL("http://example.com/acme/issues/ACM-1"))).toBeNull();
  });
});

describe("MulticaIssueTracker", () => {
  it.effect("probes Cloud credentials and lists workspaces as scopes", () => {
    const { requests, run } = fakeMultica({
      "GET /api/me": () => USER_PATRICK,
      "GET /api/workspaces": () => [WS_ACME],
      "GET /api/config": () => ({}),
    });
    return Effect.gen(function* () {
      const result = yield* run((tracker) => tracker.probeCredential(CLOUD_STORED));
      expect(result).toEqual({
        account: "Patrick",
        workspace: "multica.ai",
        scopes: [{ key: "acme", name: "Acme Engineering" }],
      });
      expect(requests[0]?.origin).toBe(MULTICA_CLOUD_API_ORIGIN);
      expect(requests[0]?.authorization).toBe("Bearer mul_test_token_12345");
    });
  });

  it.effect("probes self-hosted credentials using daemon_app_url from /api/config", () => {
    const { requests, run } = fakeMultica(
      {
        "GET /api/me": () => USER_PATRICK,
        "GET /api/workspaces": () => [WS_ACME],
        "GET /api/config": () => ({ daemon_app_url: "https://app.multica.internal" }),
      },
      SELF_HOSTED_STORED,
    );
    return Effect.gen(function* () {
      const result = yield* run((tracker) => tracker.probeCredential(SELF_HOSTED_STORED));
      expect(result.workspace).toBe("app.multica.internal");
      expect(requests[0]?.origin).toBe("https://api.multica.internal");
    });
  });

  it.effect(
    "lists issues with state, involvement, label, assignee, query, and offset pagination",
    () => {
      const { requests, run } = fakeMultica({
        "GET /api/workspaces": () => [WS_ACME],
        "GET /api/config": () => ({}),
        "GET /api/workspaces/ws-uuid-acme/members": () => [MEMBER_PATRICK, MEMBER_ALEX],
        "GET /api/issue-statuses": () => ({ statuses: STATUSES }),
        "GET /api/me": () => USER_PATRICK,
        "GET /api/labels": () => ({ labels: LABELS }),
        "GET /api/issues": () => ({
          issues: [makeIssue("ACM-10")],
          total: 3,
        }),
      });
      return Effect.gen(function* () {
        const page = yield* run((tracker) =>
          tracker.listIssues({
            cwd: "/repo",
            host: MULTICA_HOST,
            scope: "acme",
            state: "open",
            involvement: "authored",
            viewer: "patrick@acme.test",
            limit: 1,
            query: "login",
            labels: ["bug"],
            assignee: "alex@acme.test",
            sort: "created",
            cursor: "1",
          }),
        );
        expect(page.items).toHaveLength(1);
        expect(page.items[0]).toMatchObject({
          key: "ACM-10",
          displayKey: "ACM-10",
          url: `${MULTICA_CLOUD_APP_ORIGIN}/acme/issues/ACM-10`,
          state: { category: "open", name: "In Progress" },
          labels: [{ name: "bug", color: "ef4444" }],
        });
        expect(page.nextCursor).toBe("2");
        const listReq = requests.find((r) => r.path === "/api/issues");
        expect(listReq?.workspaceId).toBe(WS_ACME.id);
        expect(listReq?.query.get("status_categories")).toBe("unstarted,started");
        expect(listReq?.query.get("creator_id")).toBe(USER_PATRICK.id);
        expect(listReq?.query.get("assignee_id")).toBe(MEMBER_ALEX.user_id);
        expect(listReq?.query.get("label_ids")).toBe("lbl-bug");
        expect(listReq?.query.get("q")).toBe("login");
        expect(listReq?.query.get("sort")).toBe("created_at");
        expect(listReq?.query.get("offset")).toBe("1");
      });
    },
  );

  it.effect(
    "reads issue detail with workflow states, reactions, and live comments (filtering tombstones)",
    () => {
      const { run } = fakeMultica({
        "GET /api/workspaces": () => [WS_ACME],
        "GET /api/config": () => ({}),
        "GET /api/workspaces/ws-uuid-acme/members": () => [MEMBER_PATRICK, MEMBER_ALEX],
        "GET /api/issue-statuses": () => ({ statuses: STATUSES }),
        "GET /api/me": () => USER_PATRICK,
        "GET /api/issues/ACM-12": () =>
          makeIssue("ACM-12", {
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
          tracker.getIssue({ cwd: "/repo", host: MULTICA_HOST, scope: "acme", key: "ACM-12" }),
        );
        expect(detail.body).toBe("Description for ACM-12");
        expect(detail.states.map((s) => s.name)).toEqual([
          "Todo",
          "In Progress",
          "Done",
          "Cancelled",
        ]);
        expect(detail.reactions).toEqual([
          { content: "thumbs-up", count: 2, actors: ["Alex"], viewerHasReacted: true },
        ]);
        expect(detail.comments).toHaveLength(1);
        expect(detail.comments[0]?.body).toBe("Looks good");
        expect(detail.comments[0]?.reactions).toEqual([
          { content: "rocket", count: 1, actors: [], viewerHasReacted: true },
        ]);
      });
    },
  );

  it.effect("creates, comments, updates, transitions state, and toggles reactions", () => {
    const { requests, run } = fakeMultica({
      "GET /api/workspaces": () => [WS_ACME],
      "GET /api/config": () => ({}),
      "GET /api/labels": () => ({ labels: LABELS }),
      "GET /api/workspaces/ws-uuid-acme/members": () => [MEMBER_PATRICK, MEMBER_ALEX],
      "GET /api/issue-statuses": () => ({ statuses: STATUSES }),
      "POST /api/issues": () => makeIssue("ACM-99"),
      "GET /api/issues/ACM-99": () => makeIssue("ACM-99", { labels: [LABELS[0]] }),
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
        requests.some((r) => r.method === "POST" && r.path === "/api/issues/issue-uuid-99/labels"),
      ).toBe(true);
      expect(
        requests.some(
          (r) => r.method === "DELETE" && r.path === "/api/issues/issue-uuid-99/labels/lbl-bug",
        ),
      ).toBe(true);
      const stateReq = requests.find(
        (r) =>
          r.method === "PUT" &&
          r.path === "/api/issues/issue-uuid-99" &&
          typeof r.body === "object" &&
          r.body !== null &&
          "status" in r.body,
      );
      expect(stateReq?.body).toEqual({ status: "done" });
    });
  });

  it.effect(
    "maps HTTP 401, 404, 429 rate limits, and unknown status/workspace failures accurately",
    () => {
      const authFail = fakeMultica({
        "GET /api/me": () => mock(401, { error: "invalid token" }),
        "GET /api/workspaces": () => mock(401, { error: "invalid token" }),
        "GET /api/config": () => ({}),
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
      const unknownState = fakeMultica({
        "GET /api/workspaces": () => [WS_ACME],
        "GET /api/issues/ACM-1": () => makeIssue("ACM-1"),
        "GET /api/issue-statuses": () => ({ statuses: STATUSES }),
      });

      return Effect.gen(function* () {
        const err401 = yield* Effect.flip(
          authFail.run((tracker) => tracker.probeCredential(CLOUD_STORED)),
        );
        expect(err401.reason).toBe("unauthenticated");
        expect(err401.detail).toContain("invalid token");

        const err429 = yield* Effect.flip(
          rateLimited.run((tracker) => tracker.getViewer({ cwd: "/repo", host: MULTICA_HOST })),
        );
        expect(err429.reason).toBe("rate-limited");
        expect(err429.retryAt).toBeDefined();

        const err404 = yield* Effect.flip(
          notFound.run((tracker) =>
            tracker.getIssue({ cwd: "/repo", host: MULTICA_HOST, scope: "acme", key: "ACM-404" }),
          ),
        );
        expect(err404.reason).toBe("not-found");

        const errState = yield* Effect.flip(
          unknownState.run((tracker) =>
            tracker.setState!({
              cwd: "/repo",
              host: MULTICA_HOST,
              scope: "acme",
              key: "ACM-1",
              state: "Nonexistent",
            }),
          ),
        );
        expect(errState.reason).toBe("failed");
      });
    },
  );

  it.effect("rejects invalid server URLs before sending network requests", () => {
    const { requests, run } = fakeMultica({});
    return Effect.gen(function* () {
      const err = yield* Effect.flip(
        run((tracker) =>
          tracker.probeCredential({
            token: "mul_abc",
            fields: { server: "http://insecure.example" },
          }),
        ),
      );
      expect(err.reason).toBe("unauthenticated");
      expect(requests).toHaveLength(0);
    });
  });
});
