/** Fork: what a moved agent reads about its move, as the last thing before it goes on. */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FamilyMovePlan, FamilyMovePlanThread } from "@t3tools/contracts/familyMoveRpc";
import type { FamilyThread } from "@t3tools/contracts/familyLinksFork";

const MAX_LISTED = 30;
const MOVED = "This thread has moved to ";

export const isMovedNote = (text: string): boolean => text.startsWith(MOVED);

/** How far a thread of the machine this one leaves is. */
export interface MovedRow {
  readonly state: string;
  readonly to_thread_id: ThreadId | null;
}

/** A thread that worked for this one and is not in the plan, such as an archived one. */
export interface LeftOut extends FamilyThread {
  readonly title: string;
  readonly machine: string;
}

const same = (left: FamilyThread, right: FamilyThread) =>
  left.environmentId === right.environmentId && left.threadId === right.threadId;

/** Each thread under `top` in the plan, parents first. */
const under = (plan: FamilyMovePlan, top: FamilyThread): ReadonlyArray<FamilyMovePlanThread> => {
  const found: Array<FamilyMovePlanThread> = [];
  const above: Array<FamilyThread> = [top];
  for (const parent of above)
    for (const thread of plan.threads)
      if (thread.parent !== null && same(thread.parent, parent) && !found.includes(thread)) {
        found.push(thread);
        above.push(thread);
      }
  return found;
};

const quoted = (title: string) => `"${title.replace(/\s+/g, " ").slice(0, 120)}"`;
const placeOf = ({ environmentId, threadId }: FamilyThread) =>
  `thread ${threadId}, environment ${environmentId}`;

/** Only what is sure when this thread leaves: others can still move, or be tried again. */
const whereIs = (
  thread: FamilyMovePlanThread,
  { destination }: FamilyMovePlan,
  here: EnvironmentId,
  row: MovedRow | undefined,
): string => {
  const stayed = `on ${thread.machine} (${placeOf(thread)})`;
  if (thread.unconfirmed === true)
    return `was last known on ${thread.machine || "another machine"} (${placeOf(thread)}), which did not confirm that it is still there under the same thread`;
  if (thread.environmentId === destination.environmentId)
    return `was on ${destination.label} already (thread ${thread.threadId})`;
  if (!thread.moves) return `stayed ${stayed}`;
  if (thread.environmentId !== here || row === undefined)
    return `was to go to ${destination.label} by itself, from ${thread.machine} (there ${placeOf(thread)})`;
  switch (row.state) {
    case "moved":
      return `came along (now thread ${row.to_thread_id})`;
    case "failed":
      return `could not move, so it stayed ${stayed}`;
    case "stopped":
    case "stopping":
      return `stayed ${stayed}, because the user stopped its move`;
    case "gone":
      return "was moved or deleted separately";
    default:
      return `has not left yet, and is ${stayed}`;
  }
};

export const finishedNote = (to: string): string =>
  `${MOVED}${to}. The move is finished. No card about it waits for an answer, even if an earlier message says so.`;

/** Null for a thread with none under it. */
export const familyNote = (input: {
  readonly self: FamilyThread;
  readonly plan: FamilyMovePlan;
  readonly rows: ReadonlyMap<ThreadId, MovedRow>;
  readonly leftOut: ReadonlyArray<LeftOut>;
}): string | null => {
  const { self, plan, rows, leftOut } = input;
  const threads = under(plan, self);
  const lines = [
    ...threads.map((thread) => {
      const parent = threads.find((one) => thread.parent !== null && same(one, thread.parent));
      const below = parent === undefined ? "" : `, under ${quoted(parent.title)},`;
      const where = whereIs(thread, plan, self.environmentId, rows.get(thread.threadId));
      return `- ${quoted(thread.title)}${below} ${where}.`;
    }),
    ...leftOut.map(
      (thread) =>
        `- ${quoted(thread.title)} was not in this move. It was last on ${thread.machine} (${placeOf(thread)}).`,
    ),
  ];
  if (lines.length === 0) return null;
  const more = lines.length - MAX_LISTED;
  return [
    finishedNote(plan.destination.label),
    [
      "The threads under this one, when it left:",
      ...lines.slice(0, MAX_LISTED),
      ...(more > 0 ? [`- ${more} more, which t3_thread_list can show.`] : []),
    ].join("\n"),
    `They still belong to this thread, wherever they are${
      threads.some(({ unconfirmed }) => unconfirmed === true)
        ? ". Only one that its machine did not confirm, and those under it, may belong to another thread by now"
        : ""
    }. The result of work you delegated still comes here by itself. A thread under another one reports to that one instead. To write to one on another machine, pass its environment id too; that needs a link from here to that machine. One that moves later gets a new id there.`,
  ].join("\n\n");
};

/** The heading over the reports, which says that all of them stayed behind. */
const ALL_STAYED =
  "Subagents this thread started before it moved stayed on the source machine. Their reports are in the imported conversation.";

export const withTrueHeading = (
  reports: ReadonlyArray<string>,
  /** Whether some ran inside the provider. Those cannot move. */
  hasNative: boolean,
): ReadonlyArray<string> =>
  reports.map((text) =>
    text.replace(
      ALL_STAYED,
      `${
        hasNative
          ? "Subagents that ran inside this thread stayed on the source machine. Threads it started are separate."
          : "What the threads under this one last reported."
      } A later message says where each thread is.`,
    ),
  );

export const noBranchNote = (branch: string): string =>
  `The checkout of this thread is on no branch here, because another folder on this machine still has its branch, ${branch}. Create a branch before you commit.`;
