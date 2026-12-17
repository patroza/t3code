import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { resolveCurrentProviderEnvironment } from "./DirenvEnvironment.ts";
import { ThreadGitAuthor } from "./ThreadGitAuthor.ts";

const authors = ThreadGitAuthor.of({
  resolve: (threadId) =>
    Effect.succeed(
      threadId === "mapped" ? { name: "Pat Roza", email: "pat@example.com" } : undefined,
    ),
});

const resolve = (threadId: string | undefined) =>
  resolveCurrentProviderEnvironment("/repo", { PATH: "/bin" }, threadId).pipe(
    Effect.provideService(ThreadGitAuthor, authors),
  );

describe("resolveCurrentProviderEnvironment git author", () => {
  it.effect("sets the author of a thread whose person is known", () =>
    Effect.gen(function* () {
      expect(yield* resolve("mapped")).toEqual({
        PATH: "/bin",
        GIT_AUTHOR_NAME: "Pat Roza",
        GIT_AUTHOR_EMAIL: "pat@example.com",
      });
    }),
  );

  it.effect("leaves other threads on the checkout's git identity", () =>
    Effect.gen(function* () {
      expect(yield* resolve("unmapped")).toEqual({ PATH: "/bin" });
      expect(yield* resolve(undefined)).toEqual({ PATH: "/bin" });
    }),
  );
});
