import * as NodeUtil from "node:util";

import * as Effect from "effect/Effect";

import { GitAuthorEnv } from "./gitAuthorEnv.ts";

/** Only an agent has this one: a person's terminal in a thread carries the thread id as well. */
export const AGENT_ENV = "T3_AGENT";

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
          if ((yield* GitAuthorEnv)[AGENT_ENV] !== undefined) {
            output = `${output}${NodeUtil.stripVTControlCharacters(line)}\n`.slice(-MAX_CHARS);
          }
          if (onLine !== undefined) yield* onLine(line);
        }),
    describe: (status: string, detail: string) =>
      output.trim() === "" ? detail : `The pre-push hook ${status}. It printed:\n${output.trim()}`,
  };
};
