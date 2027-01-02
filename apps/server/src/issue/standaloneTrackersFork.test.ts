import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { IssueTrackerAccountId, IssueTrackerKind } from "@t3tools/contracts/issue";
import type { IssueTrackerCredential } from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";
import * as MulticaDriver from "@t3tools/issue-tracker-multica/server/driver";

import type * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import {
  FORK_STANDALONE_TRACKERS,
  discoverForkStandaloneIssueUrl,
} from "./standaloneTrackersFork.ts";

describe("Multica server registration & cold-start self-hosted discovery", () => {
  it("registers the multica standalone issue tracker driver", async () => {
    const entry = FORK_STANDALONE_TRACKERS.find(
      ([kind]) => kind === IssueTrackerKind.make("multica"),
    );
    expect(entry).toBeDefined();
    const driver = await entry![1]();
    expect(driver.make).toBeDefined();
  });

  it.effect(
    "discovers split-origin primary and secondary self-hosted Multica links on cold start without touching /api/issues for unrelated hosts",
    () => {
      const SECONDARY = IssueTrackerAccountId.make("sec-self-host");
      const credentialsByAccount = new Map<string, IssueTrackerCredential>([
        ["primary", { token: "mul_primary", fields: { server: "https://api.multica.internal" } }],
        [SECONDARY, { token: "mul_secondary", fields: { server: "https://api2.corp.internal" } }],
      ]);
      const requestedPaths: string[] = [];

      const http = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            const url = new URL(request.url);
            requestedPaths.push(`${request.method} ${url.origin}${url.pathname}`);
            if (url.origin === "https://api.multica.internal" && url.pathname === "/api/config") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ daemon_app_url: "https://app.multica.internal" }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            if (url.origin === "https://api2.corp.internal" && url.pathname === "/api/config") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ daemon_app_url: "https://app2.corp.internal" }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ error: "unexpected" }), { status: 404 }),
            );
          }),
        ),
      );
      const host = Layer.succeed(
        IssueTrackerHost.IssueTrackerHost,
        IssueTrackerHost.IssueTrackerHost.of({
          credentials: {
            get: () =>
              IssueTrackerHost.IssueTrackerAccount.pipe(
                Effect.map((accountId) =>
                  Option.fromNullishOr(credentialsByAccount.get(accountId ?? "primary")),
                ),
              ),
          },
        }),
      );
      const bindings = {
        listAccounts: Effect.succeed([
          {
            tracker: IssueTrackerKind.make("multica"),
            accountId: SECONDARY,
            createdAt: "2026-07-01T00:00:00Z",
          },
        ]),
      } as unknown as IssueTrackerBindings.IssueTrackerBindingsRepository["Service"];

      return Effect.gen(function* () {
        const multica = yield* MulticaDriver.make;

        // Cold start: before discovery, parseIssueUrl does not yet know split-origin or secondary hosts.
        expect(
          multica.parseIssueUrl(new URL("https://app.multica.internal/acme/issues/ACM-1")),
        ).toBeNull();
        expect(
          multica.parseIssueUrl(new URL("https://app2.corp.internal/eng/issues/3D-7")),
        ).toBeNull();

        // Split-origin primary self-hosted account discovered on cold start.
        const primary = yield* discoverForkStandaloneIssueUrl(
          "https://app.multica.internal/acme/issues/ACM-1",
          [multica],
          bindings,
        );
        expect(primary?.link).toEqual({
          host: "multica.ai",
          workspace: "app.multica.internal",
          scope: "acme",
          key: "ACM-1",
        });

        // Secondary self-hosted account discovered on cold start.
        const secondary = yield* discoverForkStandaloneIssueUrl(
          "https://app2.corp.internal/eng/issues/3D-7",
          [multica],
          bindings,
        );
        expect(secondary?.link).toEqual({
          host: "multica.ai",
          workspace: "app2.corp.internal",
          scope: "eng",
          key: "3D-7",
        });

        // Unrelated host is rejected and never queries /api/issues.
        const unrelated = yield* discoverForkStandaloneIssueUrl(
          "https://unrelated.example.com/acme/issues/ACM-1",
          [multica],
          bindings,
        );
        expect(unrelated).toBeNull();
        expect(requestedPaths.some((p) => p.includes("/api/issues"))).toBe(false);
      }).pipe(Effect.provide(Layer.merge(http, host)));
    },
  );
});
