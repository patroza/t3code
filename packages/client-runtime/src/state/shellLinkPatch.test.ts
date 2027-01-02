import { expect, it } from "vite-plus/test";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";

import { applyShellStreamEvent } from "./shellReducer.ts";

it("keeps a row's other pull requests when only some arrive", () => {
  const link = (number: number, url: string) => ({
    host: "github.com",
    repository: "acme/shop",
    number,
    url,
  });
  const snapshot = {
    snapshotSequence: 1,
    projects: [],
    archivedThreads: [],
    threads: [{ id: "lead", title: "Lead", pullRequests: [link(1, "a"), link(2, "b")] }],
  } as unknown as OrchestrationV2ShellSnapshot;
  const next = applyShellStreamEvent(snapshot, {
    kind: "thread.patched",
    sequence: 2,
    location: "active",
    threadId: ThreadId.make("lead"),
    patch: { title: "Busy lead" },
    changedPullRequests: [link(2, "changed"), link(3, "new")] as never,
  });
  expect(next.threads[0]).toMatchObject({
    title: "Busy lead",
    pullRequests: [link(1, "a"), link(2, "changed"), link(3, "new")],
  });
});
