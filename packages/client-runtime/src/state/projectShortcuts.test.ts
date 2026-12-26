import {
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { threadKey } from "./entities.ts";
import { presentThreadShell } from "./models.ts";
import { v2Now, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { projectShortcuts } from "./projectShortcuts.ts";

const environmentId = EnvironmentId.make("env");
const group = (key: string, pinnedAt: string | null) => ({
  key,
  title: key,
  projects: [{ pinnedAt: null }, { pinnedAt }],
  projectRefs: [{ environmentId, projectId: ProjectId.make(key) }],
});
const thread = (id: string, project: string, over = {}) =>
  presentThreadShell(environmentId, {
    ...v2ThreadShell,
    id: ThreadId.make(id),
    projectId: ProjectId.make(project),
    ...over,
  });

it("offers pinned projects in pin order and marks the ones that need the user", () => {
  const asks = {
    status: "waiting",
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("request"),
      kind: "user_input",
      createdAt: v2Now,
    },
  };
  const shortcuts = projectShortcuts({
    groups: [
      group("t3", "2026-12-25T00:00:00.000Z"),
      group("scanner", null),
      group("ops", "2026-12-12T00:00:00.000Z"),
      group("shop", "2026-12-11T00:00:00.000Z"),
    ],
    activeKeys: ["ops"],
    threads: [
      thread("question", "shop", asks),
      thread("lead", "t3"),
      thread("quiet", "ops"),
      thread("hidden", "scanner", asks),
    ],
    askingLeads: new Set([threadKey({ environmentId, threadId: ThreadId.make("lead") })]),
  });
  expect(shortcuts.map(({ key, active, needsYou }) => [key, active, needsYou])).toEqual([
    ["shop", false, true],
    ["ops", true, false],
    ["t3", false, true],
  ]);
});

it("names a project without its owner, unless two would read the same", () => {
  const titles = projectShortcuts({
    groups: [
      group("acme/shop", "2026-12-11T00:00:00.000Z"),
      group("acme/docs", "2026-12-12T00:00:00.000Z"),
      group("other/docs", "2026-12-13T00:00:00.000Z"),
      group("ops", "2026-12-14T00:00:00.000Z"),
    ],
    activeKeys: [],
    threads: [],
    askingLeads: new Set(),
  }).map(({ title }) => title);
  expect(titles).toEqual(["shop", "acme/docs", "other/docs", "ops"]);
});
