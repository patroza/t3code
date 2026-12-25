import * as Layer from "effect/Layer";

import * as AskUserTool from "./AskUserTool.ts";
import * as DiscordLinkedChannelTool from "./DiscordLinkedChannelTool.ts";
import * as DiscordRenameThreadTool from "./DiscordRenameThreadTool.ts";
import type { toolkitRegistration, toolVisibility } from "./McpHttpServer.ts";

/**
 * Fork-registered MCP toolkits, merged beside `layerTools` in the served MCP layer, so
 * upstream tests that build `layerTools` (its context budget, its service mocks) never
 * see them. Add entries as `register(SomeToolkit, SomeHandlers.layer)`; `register`
 * and `visibility` are passed in so this module never imports McpHttpServer at runtime.
 */
export const forkMcpTools = (
  register: typeof toolkitRegistration,
  visibility: typeof toolVisibility,
) =>
  Layer.mergeAll(
    register(AskUserTool.AskUserToolkit, AskUserTool.layer).pipe(
      Layer.provide(visibility(AskUserTool.listedToLeads).layer),
    ),
    register(DiscordRenameThreadTool.DiscordRenameThreadToolkit, DiscordRenameThreadTool.layer),
    register(DiscordLinkedChannelTool.DiscordLinkedChannelToolkit, DiscordLinkedChannelTool.layer),
  );
