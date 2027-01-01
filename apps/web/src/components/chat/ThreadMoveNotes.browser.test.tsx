// oxlint-disable t3code/no-mock-soup-in-tests -- the replaced query needs a live, linked server; this test guards the fork surface against upstream merges
import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { openThreadHandoffDialog } from "../../state/threadHandoff";
import { ThreadHandoffDialogHost } from "./ThreadHandoffDialog";

const leaves = { olderMessages: 3_100, ignoredFiles: true, attachments: false };
vi.mock("~/state/query", async (original) => ({
  ...(await original<typeof import("~/state/query")>()),
  useEnvironmentQuery: () => ({
    data: {
      options: [
        {
          environmentId: "environment-workshop",
          label: "Workshop",
          projectId: "project",
          reason: null,
        },
      ],
      scratch: false,
      leaves,
    },
    error: null,
    refresh: () => {},
  }),
}));

it("says before a move what stays on this machine", async () => {
  await using _screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ThreadHandoffDialogHost />
    </RegistryContext.Provider>,
  );
  openThreadHandoffDialog({
    environmentId: EnvironmentId.make("environment-laptop"),
    threadId: ThreadId.make("thread:lead"),
  });
  const notes = page.getByTestId("thread-move-notes");
  await expect.element(notes).toBeVisible();
  await expect.element(notes.getByText("3100 older messages by agents")).toBeVisible();
  await expect.element(notes.getByText("Files that Git ignores")).toBeVisible();
  await expect.element(notes.getByText(/new thread ID/)).toBeVisible();
  await expect.element(notes.getByText(/Pictures/)).not.toBeInTheDocument();
});
