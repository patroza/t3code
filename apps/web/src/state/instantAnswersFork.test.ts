import { withoutInstantAnswers } from "@t3tools/client-runtime/state/instant-answers";
import { expect, it } from "vite-plus/test";

import { threadEnvironment } from "./threads";

// With the wrapped ones, the sender takes its own send for a second press and never sends.
it.each(["respondToUserInput", "dismissUserInput", "respondToApproval"] as const)(
  "gives the sender of answers the plain %s",
  (name) => {
    const plain = withoutInstantAnswers(threadEnvironment)[name];
    expect(plain.label).toBe(threadEnvironment[name].label);
    expect(plain).not.toBe(threadEnvironment[name]);
  },
);
