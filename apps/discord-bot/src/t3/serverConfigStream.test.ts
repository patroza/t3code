import { it as effectIt } from "@effect/vitest";
import {
  ServerConfig,
  ServerProvider,
  type ServerConfigStreamEvent,
} from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, ServerSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";
import { followBotServerConfig } from "./serverConfigStream.ts";

const config = Schema.decodeSync(ServerConfig)({
  environment: {
    environmentId: "provider-catalog-test",
    label: "test",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.0.0-test",
    capabilities: { repositoryIdentity: true, connectionProbe: true },
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie", "bearer-access-token"],
    sessionCookieName: "t3_session",
  },
  cwd: "/tmp/workspace",
  keybindingsConfigPath: "/tmp/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/tmp/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
    otlpLogsEnabled: false,
  },
  settings: Schema.encodeSync(ServerSettings)(DEFAULT_SERVER_SETTINGS),
});

const claude = Schema.decodeSync(ServerProvider)({
  instanceId: "claudeAgent",
  driver: "claudeAgent",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-15T00:00:00.000Z",
  models: [{ slug: "claude-opus-5-5", name: "Opus", isCustom: false, capabilities: null }],
});

describe("bot server config subscription", () => {
  effectIt.effect(
    "replaces the startup catalog when discovery finishes and when a provider is disabled",
    () =>
      Effect.gen(function* () {
        const events: ServerConfigStreamEvent[] = [
          { version: 1, type: "snapshot", config },
          { version: 1, type: "providerStatuses", payload: { providers: [claude] } },
          {
            version: 1,
            type: "providerStatuses",
            payload: { providers: [{ ...claude, enabled: false }] },
          },
          { version: 1, type: "snapshot", config },
        ];
        const seen: ServerConfig[] = [];
        yield* followBotServerConfig(
          { subscribeServerConfig: () => Stream.fromIterable(events) },
          (next) => seen.push(next),
        );
        expect(seen.map((next) => next.providers)).toEqual([
          [],
          [claude],
          [{ ...claude, enabled: false }],
          [],
        ]);
      }),
  );
});
