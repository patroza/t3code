/** Fork: whether GitHub would accept a merge now. See packages/contracts/src/mergeVerdictFork.ts. */

// UNSTABLE also covers a failing check nobody made required; the reader has the check state for that.
const VERDICTS: Record<string, boolean> = {
  CLEAN: true,
  HAS_HOOKS: true,
  UNSTABLE: true,
  BLOCKED: false,
  BEHIND: false,
  DIRTY: false,
};

/** Nothing for UNKNOWN, a finished pull request, or an old Enterprise Server that is not asked. */
export function toMergeVerdict(pr: {
  readonly state: string;
  readonly mergeStateStatus?: string;
}): { readonly mergeAllowed?: boolean } {
  const mergeAllowed = pr.state === "OPEN" ? VERDICTS[pr.mergeStateStatus ?? ""] : undefined;
  return mergeAllowed === undefined ? {} : { mergeAllowed };
}
