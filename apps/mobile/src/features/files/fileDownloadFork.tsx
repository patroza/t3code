// Fork-only (mobile-download): the file screen saves any workspace file, not only images and video.
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import { AppBar } from "../../components/ui/AppBar";
import type { AppBarProps } from "../../components/ui/AppBar.types";
import type { MediaActionsSource } from "../../lib/mediaActionsSource";
import { basename } from "./filePath";

const SAVE_ICON = "tray.and.arrow.down";

function hostDownloadMimeType(path: string): string {
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  return (
    (dot > 0 ? hostPreviewMimeTypeFromExtension(name.slice(dot)) : null) ??
    "application/octet-stream"
  );
}

/**
 * Preview URLs refuse spreadsheets, source, and other non-media files. A download asks for the
 * file as an attachment, which the server will serve for any type.
 */
export function fileDownloadSource(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly cwd: string | null;
  readonly relativePath: string | null;
  readonly targetPath: string | null;
  readonly directoryPath: string | null;
}): MediaActionsSource | undefined {
  const { environmentId, threadId, cwd, relativePath, targetPath } = input;
  if (environmentId === null || relativePath === null || input.directoryPath !== null) {
    return undefined;
  }
  const file = { name: basename(relativePath), mimeType: hostDownloadMimeType(relativePath) };
  if (threadId !== null && targetPath !== null) {
    return {
      ...file,
      environmentId,
      threadId,
      resource: { _tag: "media-file", threadId, path: targetPath, disposition: "attachment" },
    };
  }
  return cwd === null
    ? undefined
    : {
        ...file,
        environmentId,
        resource: {
          _tag: "draft-workspace-file",
          cwd,
          path: relativePath,
          disposition: "attachment",
        },
      };
}

type FileMenuAction = {
  readonly id: string;
  readonly title: string;
  readonly icon: string;
  readonly inline: boolean;
  readonly onPress: () => unknown;
};

export type ForkFileMenuAction = FileMenuAction & {
  readonly disabled?: boolean;
  readonly loading?: boolean;
};

type MediaActionsState = {
  readonly actions: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly run: () => void;
    readonly disabled?: boolean;
  }>;
  readonly sharing: boolean;
};

/**
 * Upstream's File actions menu, plus Save for files it has no media actions for, the save glyph,
 * and the busy state of each media action.
 */
export function forkFileMenuActions(
  actions: ReadonlyArray<FileMenuAction>,
  media: MediaActionsState,
): ReadonlyArray<ForkFileMenuAction> {
  const mediaById = new Map(media.actions.map((action) => [action.id, action]));
  const patched: ForkFileMenuAction[] = actions.map((action) => {
    const mediaAction = mediaById.get(action.id);
    if (mediaAction === undefined) return action;
    return action.id === "save"
      ? {
          ...action,
          icon: SAVE_ICON,
          disabled: mediaAction.disabled,
          loading: media.sharing,
        }
      : { ...action, disabled: mediaAction.disabled };
  });
  const save = mediaById.get("save");
  if (save === undefined || patched.some((action) => action.id === "save")) return patched;
  const saveAction: ForkFileMenuAction = {
    id: save.id,
    title: save.title,
    icon: SAVE_ICON,
    inline: false,
    disabled: save.disabled,
    loading: media.sharing,
    onPress: save.run,
  };
  const copyPath = patched.findIndex((action) => action.id === "copy-path");
  const at = copyPath === -1 ? patched.length : copyPath;
  return [...patched.slice(0, at), saveAction, ...patched.slice(at)];
}

/** The file header's app bar, with the File actions' Save as its first button. */
export function ForkFileHeaderBar({
  fileActions,
  ...props
}: AppBarProps & { readonly fileActions: ReadonlyArray<ForkFileMenuAction> }) {
  const save = fileActions.find((action) => action.id === "save" && !action.inline);
  return (
    <AppBar
      {...props}
      actions={
        save === undefined
          ? props.actions
          : [
              {
                accessibilityLabel: save.title,
                icon: SAVE_ICON,
                onPress: () => void save.onPress(),
                disabled: save.disabled === true || save.loading === true,
                loading: save.loading,
              },
              ...(props.actions ?? []),
            ]
      }
    />
  );
}
