import * as NodeUtil from "node:util";

import * as Effect from "effect/Effect";

import { GitAuthorEnv } from "./gitAuthorEnv.ts";

/** Only an agent has this one: a person's terminal in a thread carries the thread id as well. */
export const AGENT_ENV = "T3_AGENT";

/**
 * Whether this git command is an agent's. Its hooks can take gigabytes inside the server's own
 * service, so it runs at an agent's OOM score, not at the server's protected one.
 */
export const isAgentGit = Effect.map(GitAuthorEnv, (env) => env[AGENT_ENV] !== undefined);

const MAX_CHARS = 4_000;

type OnLine = (line: string) => Effect.Effect<void>;

/**
 * What a refusing pre-push hook printed, kept only for an agent's push: the agent has to act on
 * it. The app keeps upstream's message, which leaves out what a hook prints.
 */
export const agentHookOutput = () => {
  let output = "";
  return {
    /** `onLine`, also keeping the end of what an agent's push prints. */
    keeping:
      (onLine: OnLine | undefined): OnLine =>
      (line) =>
        Effect.gen(function* () {
          if (yield* isAgentGit) {
            output = `${output}${NodeUtil.stripVTControlCharacters(line)}\n`.slice(-MAX_CHARS);
          }
          if (onLine !== undefined) yield* onLine(line);
        }),
    describe: (status: string, detail: string) =>
      output.trim() === "" ? detail : `The pre-push hook ${status}. It printed:\n${output.trim()}`,
  };
};
