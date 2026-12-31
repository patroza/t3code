import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { AGENT_THREAD_ENV } from "../preview/PortScanner.ts";
import { AGENT_ENV } from "./agentHookOutputFork.ts";
import { GitAuthorEnv } from "./gitAuthorEnv.ts";

/**
 * Runs the server's git commands in `effect`, an MCP tool call, with the calling thread's marks,
 * so a repository's hooks see an agent there as they do in its own shell.
 */
export const withCallingAgentGitEnv = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.all([Effect.serviceOption(McpInvocationContext.McpInvocationContext), GitAuthorEnv]).pipe(
    Effect.flatMap(([scope, env]) => {
      const thread = Option.getOrUndefined(scope)?.thread;
      return thread === undefined
        ? effect
        : Effect.provideService(effect, GitAuthorEnv, {
            ...env,
            [AGENT_THREAD_ENV]: thread.threadId,
            [AGENT_ENV]: "1",
          });
    }),
  );
