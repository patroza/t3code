import { threadMoveNotes } from "@t3tools/client-runtime/state/thread-move";
import type { ThreadMoveLeaves } from "@t3tools/contracts/threadMoveFork";
import { useMessages } from "gt-react";

/** Fork: what a move leaves here, before it starts. */
export function ThreadMoveNotes({ leaves }: { readonly leaves: ThreadMoveLeaves | undefined }) {
  const m = useMessages();
  const notes = threadMoveNotes(leaves);
  if (notes === null) return null;
  return (
    <div className="space-y-2 text-muted-foreground text-xs" data-testid="thread-move-notes">
      {notes.stays.length === 0 ? null : (
        <div>
          <p className="font-medium text-foreground">{m(notes.title)}</p>
          <ul className="mt-1 list-disc space-y-0.5 ps-4">
            {notes.stays.map((line) => (
              <li key={m(line)}>{m(line)}</li>
            ))}
          </ul>
        </div>
      )}
      <p>{m(notes.id)}</p>
    </div>
  );
}
