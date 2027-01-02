import { IssueTrackerKind } from "@t3tools/contracts/issue";

export const MULTICA_KIND = IssueTrackerKind.make("multica");
/** Canonical host carried on `IssueRef.host` for Multica Cloud and self-hosted instances. */
export const MULTICA_HOST = "multica.ai";
export const MULTICA_CLOUD_API_ORIGIN = "https://api.multica.ai";
export const MULTICA_CLOUD_APP_ORIGIN = "https://multica.ai";

/** Multica `issuePrefixPattern` is `^[A-Z0-9]{1,10}$` (allows digit-leading prefixes like `3D-12`). */
export const MULTICA_ISSUE_IDENTIFIER_PATTERN = /^[A-Za-z0-9]{1,10}-[1-9][0-9]*$/;
const WORKSPACE_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]" || lower === "::1";
}

function isAllowedProtocol(url: URL): boolean {
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && isLoopbackHost(url.hostname);
}

/** Normalizes Cloud aliases (`www.multica.ai`) to the canonical `multica.ai` workspace host. */
export function canonicalMulticaAppHost(host: string): string {
  const lower = host.trim().toLowerCase();
  return lower === "www.multica.ai" ? MULTICA_HOST : lower;
}

/**
 * Normalizes a user-entered Multica server address to an API origin.
 * Accepts `api.multica.ai`, `multica.ai`, `https://api.example.com`, or `http://localhost:8080`.
 */
export function normalizeMulticaServerOrigin(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed.length === 0) return MULTICA_CLOUD_API_ORIGIN;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const url = URL.parse(withScheme);
  if (url === null || !isAllowedProtocol(url)) return null;
  if (!isLoopbackHost(url.hostname) && !url.hostname.includes(".")) return null;
  const host = url.host.toLowerCase();
  if (host === "multica.ai" || host === "www.multica.ai" || host === "api.multica.ai") {
    return MULTICA_CLOUD_API_ORIGIN;
  }
  return url.origin;
}

/**
 * Default web app origin for a Multica API origin when `/api/config` omits `daemon_app_url`.
 */
export function defaultMulticaAppOrigin(serverOrigin: string): string {
  const url = URL.parse(serverOrigin);
  if (url !== null && url.host.toLowerCase() === "api.multica.ai") {
    return MULTICA_CLOUD_APP_ORIGIN;
  }
  return serverOrigin;
}

/** Normalizes an advertised web app URL (e.g. `daemon_app_url` from `/api/config`). */
export function normalizeMulticaAppOrigin(input: string | null | undefined): string | null {
  if (input === undefined || input === null) return null;
  const trimmed = input.trim();
  if (trimmed.length === 0) return null;
  const url = URL.parse(trimmed);
  if (url === null || !isAllowedProtocol(url)) return null;
  return url.origin;
}

/** Canonical Multica web URL for an issue: `<appOrigin>/<workspaceSlug>/issues/<KEY>`. */
export function multicaIssueUrl(
  appOrigin: string,
  workspaceSlug: string,
  identifier: string,
): string {
  const origin = appOrigin.replace(/\/+$/u, "");
  return `${origin}/${encodeURIComponent(workspaceSlug)}/issues/${encodeURIComponent(identifier)}`;
}

function parseMulticaIssuePath(url: URL) {
  if (!isAllowedProtocol(url)) return null;
  const segments = url.pathname.replace(/\/+$/u, "").split("/");
  if (segments.length !== 4) return null;
  const [, workspaceSlug, resource, rawKey] = segments;
  if (
    workspaceSlug === undefined ||
    !WORKSPACE_SLUG_PATTERN.test(workspaceSlug) ||
    resource !== "issues" ||
    rawKey === undefined ||
    !MULTICA_ISSUE_IDENTIFIER_PATTERN.test(rawKey)
  ) {
    return null;
  }
  return {
    host: MULTICA_HOST,
    workspace: canonicalMulticaAppHost(url.host),
    scope: workspaceSlug,
    key: rawKey.toUpperCase(),
  };
}

/**
 * Cheap structural check for a Multica issue URL (`/<workspaceSlug>/issues/<PREFIX>-<n>`).
 * Used only to decide whether to read T3's per-environment connection metadata, never to claim a
 * link without matching a configured Multica account.
 */
export function parseMulticaIssueCandidateUrl(url: URL) {
  return parseMulticaIssuePath(url);
}

/**
 * Parses `https://<appHost>/<workspaceSlug>/issues/<PREFIX>-<n>`.
 * Restricted to Multica Cloud (`multica.ai` / `www.multica.ai`) plus any explicitly supplied
 * configured self-hosted `allowedHosts`.
 */
export function parseMulticaIssueUrl(
  url: URL,
  allowedHosts?: ReadonlySet<string> | ReadonlyArray<string>,
) {
  const parsed = parseMulticaIssuePath(url);
  if (parsed === null) return null;
  const isCloud = parsed.workspace === MULTICA_HOST;
  if (!isCloud) {
    if (allowedHosts === undefined) return null;
    const allowed = Array.isArray(allowedHosts)
      ? allowedHosts.some((host) => canonicalMulticaAppHost(host) === parsed.workspace)
      : (allowedHosts as ReadonlySet<string>).has(parsed.workspace);
    if (!allowed) return null;
  }
  return parsed;
}
