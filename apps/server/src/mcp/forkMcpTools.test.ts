// oxlint-disable t3code/no-mock-soup-in-tests -- fork test that predates the mock ban; the stubbed services sit outside the behavior under test
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpServer from "effect/ai/McpServer";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { RepositoryIdentityResolver } from "../project/RepositoryIdentityResolver.ts";
import { forkMcpTools } from "./forkMcpTools.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import { ThreadFamily } from "./ThreadFamilyTool.ts";
import { ThreadArrivalParts } from "./ThreadImportPartTool.ts";

// Registration only stores tool definitions, so the handlers' services are never called.
const layerForkTools = forkMcpTools(
  McpHttpServer.toolkitRegistration,
  McpHttpServer.toolVisibility,
).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(ThreadManagementService)({}),
      Layer.mock(ThreadArrivalParts)({}),
      Layer.mock(ThreadFamily)({}),
      Layer.mock(ProjectStoreV2)({}),
      Layer.mock(ProjectionStoreV2)({}),
      Layer.mock(EventSinkV2)({}),
      IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
      Layer.mock(RepositoryIdentityResolver)({}),
      NodeServices.layer,
      NodeCrypto.layer,
    ),
  ),
);

it.effect("registers the fork's MCP tools", () =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    expect(mcp.tools.map(({ tool }) => tool.name).toSorted()).toEqual([
      "ask_user",
      "discord_post_to_linked_channel",
      "discord_rename_thread",
      "lead_fresh_limit",
      "t3_thread_family",
      "t3_thread_import_part",
    ]);
  }).pipe(Effect.provide(layerForkTools)),
);
