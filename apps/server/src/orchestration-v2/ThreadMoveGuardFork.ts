/** Fork: what a thread's move to another machine does to the copy here. */
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadHandoff,
} from "@t3tools/contracts/orchestrationV2";

/** Why the history of a thread that moves, or has moved, may not change here. Null when it may. */
export const historyMoveBlocks = (
  { handoff }: Pick<OrchestrationV2AppThread, "handoff">,
  action: "rewinding" | "merging back",
): string | null => {
  switch (handoff?.state) {
    case "pending":
      return `Cancel the current machine move before ${action}.`;
    case "departing":
      return `This thread is moving to ${handoff.label}. Continue it there.`;
    case "departed":
      return `This thread moved to ${handoff.label}. Continue it there.`;
    default:
      return null;
  }
};

/** The runs that keep a thread from leaving. Queued ones do not when they go along. */
export const runsBlockingMove = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  handoff: OrchestrationV2ThreadHandoff | null,
): ReadonlyArray<OrchestrationV2Run> =>
  handoff?.state === "departing" && handoff.carriesQueue === true
    ? runs.filter((run) => run.status !== "queued")
    : runs;

/** A move that failed on its way gives the thread its turn back, so what waits there may start. */
export const releasesQueue = (command: {
  readonly expected: OrchestrationV2ThreadHandoff["state"] | null;
  readonly handoff: OrchestrationV2ThreadHandoff | null;
}): boolean => command.expected === "departing" && command.handoff?.state === "failed";
