import {
  MULTICA_HOST,
  MULTICA_KIND,
  parseMulticaIssueUrl,
} from "@t3tools/issue-tracker-multica/shared/issueUrl";

const MULTICA_LINK_HINT_PATTERN = new RegExp(
  `${MULTICA_HOST.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?::\\d*)?/|/issues/[A-Za-z][A-Za-z0-9]*-[1-9]\\d*`,
  "i",
);

/** Parses fork-added standalone tracker URLs (Multica Cloud and self-hosted). */
export function parseForkStandaloneIssueLink(url: URL) {
  const link = parseMulticaIssueUrl(url);
  return link === null ? null : { tracker: MULTICA_KIND, link };
}

/** Cheap pre-check so text without a Multica issue URL never loads tracker bindings. */
export function mayContainForkStandaloneIssueLink(text: string): boolean {
  return MULTICA_LINK_HINT_PATTERN.test(text);
}
