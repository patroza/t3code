/**
 * Fork: the pull requests of a thread row, sent as only those that changed. A busy lead links
 * hundreds, one of them changes every minute or two, and a row otherwise repeats them all.
 */
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";

type Links = ReadonlyArray<ThreadPullRequestLink>;

const keyOf = ({ host, repository, number }: ThreadPullRequestLink) =>
  `${host}/${repository}#${number}`.toLowerCase();

/** Replaces the changed links in place and adds new ones at the end. */
export function applyLinkPatch(previous: Links, changed: Links): Links {
  const byKey = new Map(changed.map((link) => [keyOf(link), link]));
  const next = previous.map((link) => {
    const key = keyOf(link);
    const replacement = byKey.get(key);
    byKey.delete(key);
    return replacement ?? link;
  });
  return [...next, ...byKey.values()];
}

/** The links that turn `previous` into `next`, or null when a patch cannot say it. */
export function linkPatch(
  previous: Links,
  next: Links,
  same: (left: ThreadPullRequestLink, right: ThreadPullRequestLink) => boolean,
): Links | null {
  const held = new Map(previous.map((link) => [keyOf(link), link]));
  const changed = next.filter((link) => {
    const before = held.get(keyOf(link));
    return before === undefined || !same(before, link);
  });
  const patched = applyLinkPatch(previous, changed);
  return patched.length === next.length &&
    patched.every((link, index) => keyOf(link) === keyOf(next[index]!))
    ? changed
    : null;
}
