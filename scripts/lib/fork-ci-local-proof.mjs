/**
 * A "Local proof" commit status says a trusted machine passed the full gate on one commit. A
 * release candidate skips the jobs that gate covers only when this matches.
 * Node builtins only: the workflow runs it before dependencies are installed.
 */

export const LOCAL_PROOF_CONTEXT = "Local proof";
/** Bump when the local gate stops covering what the skipped Fork CI jobs run. */
export const LOCAL_PROOF_VERSION = 2;
/** The GitHub App our agents and machines post as. Nobody else's status counts. */
export const LOCAL_PROOF_ACTOR = "omegent-app[bot]";
const DESCRIPTION_LIMIT = 140;

/**
 * @param {{ tree: string, workflowBlob: string, machine?: string }} proof
 */
export const formatLocalProof = ({ tree, workflowBlob, machine }) => {
  const base = `v${LOCAL_PROOF_VERSION} tree ${tree} workflow ${workflowBlob}`;
  const host = String(machine ?? "")
    .replace(/[^\w.-]+/g, "-")
    .slice(0, DESCRIPTION_LIMIT - base.length - 1);
  return host ? `${base} ${host}` : base;
};

/**
 * @param {string | null | undefined} description
 * @returns {{ version: number, tree: string, workflowBlob: string, machine: string | null } | null}
 */
export const parseLocalProof = (description) => {
  const match = /^v(\d+) tree ([0-9a-f]{40}) workflow ([0-9a-f]{40})(?: (\S+))?$/.exec(
    description ?? "",
  );
  if (!match) return null;
  return {
    version: Number(match[1]),
    tree: match[2],
    workflowBlob: match[3],
    machine: match[4] ?? null,
  };
};

/**
 * @typedef {{ context?: string, state?: string, description?: string | null, creator?: { login?: string } | null }} CommitStatus
 */

/**
 * Statuses come newest first. Only the newest trusted one counts: a failure revokes a proof, and
 * `pending` is a machine's claim that it is running the gate now.
 * @param {{ statuses: ReadonlyArray<CommitStatus>, tree: string, workflowBlob: string }} input
 * @returns {{ proven: true, proof: NonNullable<ReturnType<typeof parseLocalProof>> } | { proven: false, claimed: boolean, reason: string }}
 */
export const localProofDecision = ({ statuses, tree, workflowBlob }) => {
  const no = (/** @type {string} */ reason, claimed = false) =>
    /** @type {const} */ ({ proven: false, claimed, reason });
  const latest = statuses.find(
    (status) =>
      status?.context === LOCAL_PROOF_CONTEXT && status.creator?.login === LOCAL_PROOF_ACTOR,
  );
  if (!latest) return no("no local proof");
  const proof = parseLocalProof(latest.description);
  if (!proof) return no("local proof description is malformed");
  if (proof.version !== LOCAL_PROOF_VERSION) {
    return no(
      `local proof is format v${proof.version}, this workflow needs v${LOCAL_PROOF_VERSION}`,
    );
  }
  if (proof.tree !== tree) return no("local proof is for another tree");
  if (proof.workflowBlob !== workflowBlob) return no("local proof is for another fork-ci.yml");
  if (latest.state === "pending") return no("the local gate did not finish in time", true);
  if (latest.state !== "success") return no(`latest local proof is ${latest.state ?? "unknown"}`);
  return { proven: true, proof };
};

const CLAIM_MINUTES = 3;

/**
 * Give a machine CLAIM_MINUTES to claim the commit and `waitMinutes` to finish it. Without a claim
 * GitHub's runners start right after that. 0 checks once.
 * @param {{ statuses: () => Promise<ReadonlyArray<CommitStatus>>, tree: string, workflowBlob: string, waitMinutes: number, now?: () => number, sleep?: (ms: number) => Promise<void> }} input
 */
export const awaitLocalProof = async (input) => {
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const start = now();
  for (;;) {
    const decision = localProofDecision({ ...input, statuses: await input.statuses() });
    const waiting = !decision.proven && (decision.claimed || decision.reason === "no local proof");
    if (!waiting) return decision;
    const limit = decision.claimed ? input.waitMinutes : Math.min(CLAIM_MINUTES, input.waitMinutes);
    if (now() - start >= limit * 60_000) return decision;
    await sleep(15_000);
  }
};
