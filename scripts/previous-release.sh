#!/usr/bin/env bash
#
# previous-release.sh — the commit a release is compared with, or exit 1 when the release would go
# backwards. Fork Release calls it with the last released SHA.
#
# After fork/dev's history was rewritten, the released commit is on no branch any more. The commit
# with the same content on the new history stands for it then.
#
# Usage: previous-release.sh <released-sha> <release-sha> <branch-ref>
set -euo pipefail

released="$1" release="$2" branch="$3"

if ! git cat-file -e "${released}^{commit}" 2>/dev/null; then
  git fetch --quiet origin "${released}" || true
fi

if git merge-base --is-ancestor "${released}" "${release}"; then
  echo "${released}"
  exit 0
fi

refuse() {
  echo "error: ${released} is already released and ${release} does not contain it" >&2
  echo "If fork/dev was rebuilt, its new history lacks this content: AGENTS.fork.md, Rebuilding fork/dev" >&2
  exit 1
}

# Still on the branch: this release is just older.
if git merge-base --is-ancestor "${released}" "${branch}"; then refuse; fi

# The newest match on the whole branch, not in the release: a revert gives an older commit the same
# content too, and releasing from there would go back.
tree="$(git rev-parse --verify --quiet "${released}^{tree}")" || refuse
same="$(git log --first-parent --format='%T %H' "${branch}" |
  awk -v tree="${tree}" '$1 == tree && !found { print $2; found = 1 }')"
if [[ -z "${same}" ]] || ! git merge-base --is-ancestor "${same}" "${release}"; then refuse; fi

echo "The history was rewritten: ${same} has the content of the released ${released}." >&2
echo "${same}"
