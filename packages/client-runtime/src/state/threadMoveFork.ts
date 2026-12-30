/** Fork: what the user is told before a thread moves to another machine. */
import type { ThreadMoveLeaves } from "@t3tools/contracts/threadMoveFork";
import { msg, type Msg, part, plural } from "gt-i18n";

export interface ThreadMoveNotes {
  readonly title: Msg | string;
  /** What stays here, one line each. */
  readonly stays: ReadonlyArray<Msg | string>;
  readonly id: Msg | string;
}

/** Null from a server that does not say. */
export const threadMoveNotes = (leaves: ThreadMoveLeaves | undefined): ThreadMoveNotes | null =>
  leaves === undefined
    ? null
    : {
        title: msg`Stays on this machine`,
        stays: [
          ...(leaves.olderMessages === 0
            ? []
            : [
                msg`${plural(leaves.olderMessages, {
                  one: part`${{ count: leaves.olderMessages }} older message by agents`,
                  other: part`${{ count: leaves.olderMessages }} older messages by agents`,
                })}`,
              ]),
          ...(leaves.attachments ? [msg`Pictures and files in messages`] : []),
          ...(leaves.ignoredFiles ? [msg`Files that Git ignores`] : []),
        ],
        id: msg`The moved thread gets a new thread ID. Rights that other tools gave the old ID do not carry over.`,
      };
