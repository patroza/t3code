#!/usr/bin/env bash

set -euo pipefail

base_sha="${1:-}"
head_sha="${2:-}"

if [[ ! "${base_sha}" =~ ^[0-9a-f]{40}$ ]] || [[ ! "${head_sha}" =~ ^[0-9a-f]{40}$ ]]; then
  echo "usage: $0 <base-sha> <head-sha>" >&2
  exit 2
fi

is_non_runtime_path() {
  case "$1" in
    .agents/* | .github/* | docs/* | \
      AGENTS.md | CLAUDE.md | README.md | */README.md | \
      *.md | *.mdx | *.snap | \
      *.test.* | *.spec.* | \
      test/* | tests/* | */test/* | */tests/* | \
      */__snapshots__/* | */__tests__/* | */testUtils/* | */fixtures/* | \
      apps/server/scripts/acp-mock-agent.ts | scripts/release-smoke.ts)
      return 0
      ;;
    # A desktop app of its own, built and published by fork-quick-add.yml.
    apps/quick-add/*)
      return 0
      ;;
    # Fork CI and agent tooling that no build, install or server runs. Whole names only: an
    # unlisted script counts as runtime. scripts/fork-candidate.test.mjs guards this list.
    fork-seams.txt | \
      scripts/agent-gh.mjs | \
      scripts/agent-pr-ready.mjs | \
      scripts/agent-pre-push.mjs | \
      scripts/check-fork-seams.mjs | \
      scripts/classify-deployment-diff.sh | \
      scripts/dispatch-mobile-releases.sh | \
      scripts/fork-candidate.mjs | \
      scripts/link-rebuilt-history.sh | \
      scripts/merge-upstream.mjs | \
      scripts/previous-release.sh | \
      scripts/lib/agent-env.mjs | \
      scripts/lib/agent-fork-dev.mjs | \
      scripts/lib/agent-gate-resilience.mjs | \
      scripts/lib/agent-gh-policy.mjs | \
      scripts/lib/agent-local-proof.mjs | \
      scripts/lib/agent-pr-state.mjs | \
      scripts/lib/agent-ship-gate-cache.mjs | \
      scripts/lib/fork-candidate.mjs | \
      scripts/lib/fork-ci-local-proof.mjs)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

runtime_paths=()
non_runtime_paths=()
while IFS= read -r -d '' path; do
  if is_non_runtime_path "${path}"; then
    non_runtime_paths+=("${path}")
  else
    runtime_paths+=("${path}")
  fi
done < <(git diff --name-only -z "${base_sha}" "${head_sha}")

printf 'Changed paths: %d runtime, %d non-runtime\n' \
  "${#runtime_paths[@]}" "${#non_runtime_paths[@]}"

server=false
# server_code tracks whether the SERVER PROCESS's own code (not just the web
# bundle it serves) changed. apps/web changes leave server=true but keep the
# server hot-swappable: the running process serves dist/client live from disk,
# so new assets can be swapped in without a restart. Only a true server_code
# change forces a process restart.
server_code=false
discord=false
vscode=false
mobile=false
desktop=false

select_all() {
  server=true
  server_code=true
  discord=true
  vscode=true
  mobile=true
  desktop=true
}

for path in "${runtime_paths[@]}"; do
  case "${path}" in
    apps/discord-bot/*)
      discord=true
      ;;
    apps/vscode/*)
      vscode=true
      ;;
    apps/mobile/*)
      mobile=true
      ;;
    apps/desktop/*)
      desktop=true
      ;;
    apps/server/*)
      server=true
      server_code=true
      ;;
    apps/web/*)
      # The web application is served by both standalone servers and packaged
      # desktop clients. It changes the served bundle but not the server process
      # code, so the server can be hot-swapped (assets replaced on disk) rather
      # than restarted. Desktop bundles its own copy, so it still rebuilds.
      server=true
      desktop=true
      ;;
    packages/contracts/* | packages/shared/* | packages/client-runtime/*)
      # These packages cross every client/server boundary in the private fleet.
      select_all
      ;;
    *)
      # Root manifests, lockfiles, build tooling, and newly introduced runtime
      # paths are deliberately conservative until assigned a narrower owner.
      select_all
      ;;
  esac
done

deploy=false
if [[ "${server}" == "true" || "${discord}" == "true" || "${vscode}" == "true" ||
      "${mobile}" == "true" || "${desktop}" == "true" ]]; then
  deploy=true
fi

# The server target is affected purely through its served web bundle (no server
# process code changed), so ops can hot-swap dist/client on the running server
# instead of restarting it. Hot-swap MUST promote a complete tree atomically
# (stage → rename); never delete the live dist/client first or desktop opens
# to "Not Found" / 503. Desktop, if flagged, still rebuilds independently.
web_hot_swap=false
if [[ "${server}" == "true" && "${server_code}" == "false" ]]; then
  web_hot_swap=true
fi

if [[ "${deploy}" == "true" ]]; then
  printf 'Runtime-affecting paths:\n'
  printf '  %s\n' "${runtime_paths[@]}"
else
  printf 'Only tests, documentation, agent metadata, or CI metadata changed.\n'
fi

printf 'deploy=%s\n' "${deploy}"
printf 'server=%s\n' "${server}"
printf 'web_hot_swap=%s\n' "${web_hot_swap}"
printf 'discord=%s\n' "${discord}"
printf 'vscode=%s\n' "${vscode}"
printf 'mobile=%s\n' "${mobile}"
printf 'desktop=%s\n' "${desktop}"
