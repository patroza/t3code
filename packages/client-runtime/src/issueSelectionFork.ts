/** Fork-added standalone trackers that support at most one assignee per issue. */
export function isForkSingleAssigneeTracker(tracker: string): boolean {
  return tracker === "multica";
}
