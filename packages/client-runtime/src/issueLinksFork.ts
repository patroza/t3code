import type { IssueTrackerConnectionList } from "@t3tools/contracts/issue";
import {
  MULTICA_HOST,
  MULTICA_KIND,
  canonicalMulticaAppHost,
  parseMulticaIssueUrl,
} from "@t3tools/issue-tracker-multica/shared/issueUrl";

/** Matches Multica Cloud links (`multica.ai` / `www.multica.ai`) without firing on arbitrary hosts. */
const MULTICA_CLOUD_LINK_HINT_PATTERN = new RegExp(
  `(?:www\\.)?${MULTICA_HOST.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?::\\d*)?/`,
  "i",
);

function configuredMulticaHosts(
  trackers: IssueTrackerConnectionList | undefined,
): ReadonlySet<string> | undefined {
  if (trackers === undefined) return undefined;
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

/**
 * Parses fork-added standalone tracker URLs. Restricted to Multica Cloud unless `trackers`
 * supplies configured self-hosted Multica app hosts.
 */
export function parseForkStandaloneIssueLink(url: URL, trackers?: IssueTrackerConnectionList) {
  const link = parseMulticaIssueUrl(url, configuredMulticaHosts(trackers));
  return link === null ? null : { tracker: MULTICA_KIND, link };
}

/** Cheap pre-check so text without a Multica Cloud URL never loads tracker bindings. */
export function mayContainForkStandaloneIssueLink(text: string): boolean {
  return MULTICA_CLOUD_LINK_HINT_PATTERN.test(text);
}
