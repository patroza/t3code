import type { IssueTrackerConnectionList } from "@t3tools/contracts/issue";
import {
  MULTICA_HOST,
  MULTICA_KIND,
  canonicalMulticaAppHost,
  parseMulticaIssueCandidateUrl,
  parseMulticaIssueUrl,
} from "@t3tools/issue-tracker-multica/shared/issueUrl";

/**
 * Cheap candidate hint so ChatMarkdown loads T3's per-environment `issueTrackerEnvironment.connections`
 * query for Multica Cloud or self-hosted Multica issue-shaped URLs (`/<slug>/issues/<PREFIX>-<n>`),
 * while staying false for ordinary prose and git-host `/<owner>/<repo>/issues/<number>` URLs.
 * Actual link claiming always happens against that environment's connected Multica accounts.
 */
const MULTICA_CANDIDATE_HINT_PATTERN = new RegExp(
  `(?:www\\.)?${MULTICA_HOST.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?::\\d*)?/|https?://[^/\\s]+/[A-Za-z0-9][A-Za-z0-9_-]*/issues/[A-Za-z0-9]{1,10}-[1-9]\\d*(?:[/?#\\s]|$)`,
  "i",
);

function configuredMulticaHosts(
  trackers: IssueTrackerConnectionList,
): ReadonlySet<string> | undefined {
  const hosts = new Set<string>();
  for (const connection of [...trackers.trackers, ...(trackers.accounts ?? [])]) {
    if (
      connection.tracker === MULTICA_KIND &&
      connection.account !== null &&
      connection.workspace !== undefined
    ) {
      hosts.add(canonicalMulticaAppHost(connection.workspace));
    }
  }
  return hosts.size > 0 ? hosts : undefined;
}

/** Without `trackers`, checks Multica URL shape for T3 metadata lookup; with `trackers`, matches connected accounts only. */
export function parseForkStandaloneIssueLink(url: URL, trackers?: IssueTrackerConnectionList) {
  const link =
    trackers === undefined
      ? parseMulticaIssueCandidateUrl(url)
      : parseMulticaIssueUrl(url, configuredMulticaHosts(trackers));
  return link === null ? null : { tracker: MULTICA_KIND, link };
}

/** Cheap pre-check so text without a Multica issue-shaped URL never loads tracker connections. */
export function mayContainForkStandaloneIssueLink(text: string): boolean {
  return MULTICA_CANDIDATE_HINT_PATTERN.test(text);
}
