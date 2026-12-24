// oxlint-disable t3code/no-mock-soup-in-tests -- renders without the native AppBar
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));

const { fileDownloadSource, forkFileMenuActions } = await import("./fileDownloadFork");

function readSource(relativePath: string): string {
  return NodeFS.readFileSync(NodeURL.fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");
}

const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("thread");
const noop = () => {};

describe("mobile-download hooks", () => {
  it.each([
    ["./ThreadFilesRouteScreen.tsx", "<ForkFileHeaderBar"],
    ["./ThreadFilesRouteScreen.tsx", "fileDownloadSource({"],
    ["./ThreadFilesRouteScreen.tsx", "forkFileMenuActions(fileMenuActions, mediaActions)"],
    ["../threads/ThreadInlineFilePreview.tsx", "withForkDownloadButton(UpstreamFileCardHeader)"],
    ["../threads/ThreadFeed.tsx", "FORK_FILE_ATTACHMENTS_DOWNLOAD ?"],
    ["../threads/ThreadFeed.tsx", "onDownload={() => shareFile(sourceIdentifier)}"],
  ])("%s keeps %s", (file, hook) => {
    expect(readSource(file)).toContain(hook);
  });
});

describe("fileDownloadSource", () => {
  const base = {
    environmentId,
    threadId,
    cwd: "/repo",
    relativePath: "data/report.xlsx",
    targetPath: "/repo/data/report.xlsx",
    directoryPath: null,
  };

  it("downloads a thread file as an attachment", () => {
    expect(fileDownloadSource(base)).toMatchObject({
      name: "report.xlsx",
      threadId,
      resource: { _tag: "media-file", path: "/repo/data/report.xlsx", disposition: "attachment" },
    });
  });

  it("downloads a draft workspace file without a thread", () => {
    expect(fileDownloadSource({ ...base, threadId: null })).toMatchObject({
      resource: { _tag: "draft-workspace-file", cwd: "/repo", path: "data/report.xlsx" },
    });
  });

  it("skips directories", () => {
    expect(fileDownloadSource({ ...base, directoryPath: "/repo/data" })).toBeUndefined();
  });
});

describe("forkFileMenuActions", () => {
  const copyPath = { id: "copy-path", title: "Copy path", icon: "doc.on.doc", inline: false };
  const save = { id: "save", title: "Save or share", run: noop, disabled: false };

  it("adds Save before Copy path when upstream has no media actions", () => {
    const actions = forkFileMenuActions([{ ...copyPath, onPress: noop }], {
      actions: [save],
      sharing: false,
    });
    expect(actions.map(({ id }) => id)).toEqual(["save", "copy-path"]);
    expect(actions[0]).toMatchObject({ icon: "tray.and.arrow.down", inline: false });
  });

  it("marks upstream's media Save busy while sharing", () => {
    const actions = forkFileMenuActions(
      [
        {
          id: "save",
          title: "Opening share sheet…",
          icon: "square.and.arrow.up",
          inline: false,
          onPress: noop,
        },
      ],
      { actions: [{ ...save, disabled: true }], sharing: true },
    );
    expect(actions).toEqual([
      expect.objectContaining({
        id: "save",
        icon: "tray.and.arrow.down",
        disabled: true,
        loading: true,
      }),
    ]);
  });
});
