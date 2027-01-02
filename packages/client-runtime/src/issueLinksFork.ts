import type { IssueTrackerConnectionList } from "@t3tools/contracts/issue";
import * as AsyncResult from "effect/reactivity/AsyncResult";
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

/** Configured self-hosted Multica web app hosts per environment, synced from ServerConfig and connections. */
const knownMulticaHostsByEnv = new Map<string, ReadonlySet<string>>();

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function allKnownMulticaHosts(): ReadonlySet<string> | undefined {
  if (knownMulticaHostsByEnv.size === 0) return undefined;
  const merged = new Set<string>();
  for (const hosts of knownMulticaHostsByEnv.values()) {
    for (const host of hosts) merged.add(host);
  }
  return merged.size > 0 ? merged : undefined;
}

/** Syncs known self-hosted Multica app hosts for an environment (e.g. from ServerConfig). */
export function syncMulticaKnownHosts(
  environmentId: string,
  hosts: ReadonlyArray<string> | undefined,
): void {
  if (hosts === undefined) return;
  const next = new Set<string>();
  for (const raw of hosts) {
    const normalized = canonicalMulticaAppHost(raw);
    if (normalized.length > 0 && normalized !== MULTICA_HOST) {
      next.add(normalized);
    }
  }
  if (next.size === 0) {
    knownMulticaHostsByEnv.delete(environmentId);
  } else {
    knownMulticaHostsByEnv.set(environmentId, next);
  }
}

/** Syncs known self-hosted Multica app hosts from a live/cached `IssueTrackerConnectionList`. */
function syncMulticaKnownHostsFromConnections(
  environmentId: string,
  list: IssueTrackerConnectionList,
): void {
  const hosts: string[] = [];
  for (const connection of [...list.trackers, ...(list.accounts ?? [])]) {
    if (
      connection.tracker === MULTICA_KIND &&
      connection.account !== null &&
      connection.workspace !== undefined
    ) {
      hosts.push(connection.workspace);
    }
  }
  syncMulticaKnownHosts(environmentId, hosts);
}

/** Observes a connections query result and keeps known self-hosted Multica hosts in sync. */
export function observeMulticaConnections<E>(
  environmentId: string,
  result: AsyncResult.AsyncResult<IssueTrackerConnectionList, E>,
): AsyncResult.AsyncResult<IssueTrackerConnectionList, E> {
  if (AsyncResult.isSuccess(result)) {
    syncMulticaKnownHostsFromConnections(environmentId, result.value);
  }
  return result;
}

/** Clears all tracked hosts between isolated unit tests. */
export function resetMulticaKnownHostsForTest(): void {
  knownMulticaHostsByEnv.clear();
}

function configuredMulticaHosts(
  trackers: IssueTrackerConnectionList | undefined,
): ReadonlySet<string> | undefined {
  if (trackers === undefined) return allKnownMulticaHosts();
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
 * Parses fork-added standalone tracker URLs. Restricted to Multica Cloud plus configured
 * self-hosted Multica app hosts (from `trackers` when supplied, else synced per-environment hosts).
 */
export function parseForkStandaloneIssueLink(url: URL, trackers?: IssueTrackerConnectionList) {
  const link = parseMulticaIssueUrl(url, configuredMulticaHosts(trackers));
  return link === null ? null : { tracker: MULTICA_KIND, link };
}

/**
 * Cheap pre-check so text without a Multica Cloud or configured self-hosted Multica host never
 * loads tracker bindings.
 */
export function mayContainForkStandaloneIssueLink(text: string): boolean {
  if (MULTICA_CLOUD_LINK_HINT_PATTERN.test(text)) return true;
  for (const hosts of knownMulticaHostsByEnv.values()) {
    for (const host of hosts) {
      if (new RegExp(`${escapeRegExp(host)}(?::\\d*)?/`, "i").test(text)) {
        return true;
      }
    }
  }
  return false;
}
