#!/usr/bin/env bash
#
# link-rebuilt-history.sh — run before force pushing a rebuilt fork/dev. Prints a commit with the
# content of the new tip and the old tip as its second parent: push that one.
#
# Fork Release and the machines only take a version that contains the one they have. Without the
# link, no version of the rebuilt branch does, and nothing can be released any more.
#
# The link claims that the new tip has everything the old one had, so that is checked first: the old
# tip merged with the new upstream base has to give the content of the new tip. Name the files that
# may differ, such as resolved conflicts, after reading them.
#
# Usage: link-rebuilt-history.sh <old-tip> <new-tip> [file-that-may-differ]...
#   FORK_SEAMS_UPSTREAM_REF  the upstream branch (default: upstream/main), up to date
set -euo pipefail

if [[ $# -lt 2 ]]; then
  echo "usage: $0 <old-tip> <new-tip> [file-that-may-differ]..." >&2
  exit 2
fi
old="$(git rev-parse --verify "$1^{commit}")"
new="$(git rev-parse --verify "$2^{commit}")"
shift 2

if git merge-base --is-ancestor "${old}" "${new}"; then
  echo "${new}"
  exit 0
fi

base="$(git merge-base "${new}" "${FORK_SEAMS_UPSTREAM_REF:-upstream/main}")"
status=0
merged="$(git merge-tree --write-tree --name-only --no-messages "${base}" "${old}")" || status=$?
# 1 means conflicts, which show up as files that differ.
if [[ "${status}" -gt 1 ]]; then
  echo "error: could not merge ${old} with upstream ${base}" >&2
  exit 2
fi
tree="${merged%%$'\n'*}"

unexplained=()
while IFS= read -r -d '' path; do
  for named in "$@"; do
    [[ "${path}" == "${named}" ]] && continue 2
  done
  unexplained+=("${path}")
done < <(git diff --no-renames --name-only -z "${tree}" "${new}")

if [[ "${#unexplained[@]}" -gt 0 ]]; then
  {
    echo "error: ${new} is not ${old} on upstream ${base}. These files differ:"
    printf '  %s\n' "${unexplained[@]}"
    echo "Compare them with: git diff ${tree} ${new} -- <file>"
    echo "Add a file to the command only when nothing of the old tip is missing in it."
  } >&2
  exit 1
fi

message="chore: link the history from before the rebuild of fork/dev

The content is that of ${new}. The second parent ${old} is the previous tip."
if [[ $# -gt 0 ]]; then
  message+="

Read by hand, because they differ from a plain merge:
$(printf -- '- %s\n' "$@")"
fi
git commit-tree "${new}^{tree}" -p "${new}" -p "${old}" -m "${message}"
