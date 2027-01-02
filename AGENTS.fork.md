# AGENTS.fork.md

Fork-only rules for `patroza/t3code`, a downstream fork of `pingdotgg/t3code`. `AGENTS.md` is
upstream's file and stays upstream's apart from the one line that points here. Where the two
disagree, this file wins.

Follow a lasting directive about code at once. Build no rule unasked. A thread under a lead reports
it, or a mistake that keeps returning, to its lead with the maintainer's exact words. One without a
lead asks them on a card or as usual, only when the mistake came back in separate work, several
places have it, it risks data loss, a security hole or an outage, or they ask. Give the exact words,
best solution (line here, shared component, stricter type, rule), hits wrong and fine, one example
refused, one allowed. After a yes, check that no rule covers it. Before the merge, someone other than
its author compares it with those words.

## Branches

```text
pingdotgg/t3code:main
    └── main        exact upstream mirror, fast-forward only
            └── fork/dev   product: PR target, squash-merge, release source
```

- Branch every change from `fork/dev` and open its PR against `fork/dev`. Never target `main`.
- Do not push `main` except to fast-forward it to `upstream/main`. Never merge fork work into it,
  and never use GitHub's **Sync fork** button.
- Independent features get parallel PRs. Chain PRs only when one change needs another, and merge the
  chain bottom-up.
- Upstreamable work lands in `fork/dev` too. To send it upstream, open a separate PR from a branch
  cut from upstream `main`.
- The `fork/dev` ruleset requires a PR and the Fork CI checks (`Check`, `Test`, `Mobile Native
  Static Analysis`, `Release Smoke`) on every merge. It does not require linear history, so upstream
  merge commits land, and no user can bypass it, so nothing lands red, upstream merges included.
  Treat a red `Fork Seams` check as blocking too.

## The seam rule

Upstream merges stay cheap only while fork changes stay out of upstream's files.

- Fork logic lives in files that do not exist upstream (`fooFork.ts`, `forkIntegrations.ts`,
  `app.config.fork.ts`, ...). Prefer upstream extension points that already exist: registries, layer
  lists, toolkit registration, optional schema fields.
- An upstream file may only get a hook: an import plus a single call, spread, registration, or
  layer entry. When an edit cannot shrink to a hook (an optional contract field inside an upstream
  struct), keep it minimal and say why.
- Every upstream file the fork modifies or deletes is listed in `fork-seams.txt` as
  `<path>  # <feature>: <why>`, sorted. Every other upstream file stays byte-identical to the
  upstream merge base. `node scripts/check-fork-seams.mjs` enforces this; Fork CI runs it as
  `Fork Seams`. It also warns about entries that no longer differ: drop them.
- Upstream workflows stay byte-identical too. Fork CI/CD lives in `fork-*.yml` and other fork-only
  workflows, fork mobile identity in `apps/mobile/eas.fork.json`.
- Do not edit upstream test files. Fork tests live in fork-only test files and assert only what the
  fork owns. Never pin upstream shapes: no full migration lists, full settings catalogs, source-text
  `toContain` of upstream components, or full `vi.mock` export lists.
- Do not change upstream behavior, constants, or caching. Behavior upstream lacks goes behind the
  fork module.
- Persistence: true upstream migrations stay in `Migrations.ts`; fork migrations go in
  `ForkMigrations.ts` (table `t3_fork_sql_migrations`) with stable ids. Never share a ledger.
- Fork user docs are fork-only pages in `docs/user/` (`github-pr-conversations.md`,
  `jira-issue-conversations.md`, `mcp-client-tokens.md`). Do not add fork text or links to
  upstream pages or to `docs/README.md`; link from the fork page to upstream's instead.
- Fork UI strings go in `apps/{web,mobile}/src/i18n/fork-translations/<locale>.json`, never in
  upstream's `translations/`. `vp run i18n:generate` writes only the fork catalogs (keys upstream's
  `en.json` lacks); translate new keys there. `vp run i18n:check` checks both layers.
- Fork product and UI changes land with a test that fails if the surface disappears, such as an
  `aria-label` or `data-testid` existence check.

## Upstream merges

Merge upstream small and often; a short range is a short conflict list. The sequence is
`.agents/skills/update-upstream/SKILL.md`; `node scripts/merge-upstream.mjs` runs its mechanical
steps up to a draft PR and stops for superseded-feature drops, real conflicts, and failed checks.
The rules:

- An upstream merge is a real merge commit. Land its PR with `gh pr merge <n> --merge`, never the
  GitHub button: ordinary fork PRs squash, so the button remembers squash and drops the second
  parent. `upstream-lineage-guard.yml` flags that on the next `fork/dev` push.
- Before merging, check the incoming range against `fork-seams.txt` and the fork-only modules. A
  fork change that upstream now covers (same behavior, same fix, or a superseding feature) is
  dropped first: its fork-only files, its hooks, and its `fork-seams.txt` line. The fork keeps a
  change only while upstream has nothing equivalent. Name every drop in the merge PR body.
- Resolve conflicts as a 3-way merge, never a whole-file `--ours`/`--theirs`. In a seam file, take
  upstream's version and re-apply the fork's hook.
- After the merge, the seams check is green, the build compiles, and the full suite (Fork CI on a
  `sync/upstream*` branch) passes before it lands.
  Never land red.
- After a merge that touches dependencies, regenerate the lockfile
  (`CI= pnpm install --no-frozen-lockfile`) instead of taking either side of `pnpm-lock.yaml`.

## Rebuilding fork/dev

`fork/dev` is upstream's commit plus our own commits. Only when a person asks for it, merged PRs are
rolled into the fork's area commits with a force push. The old history never comes back: no commit
that links it, and no merge of a branch that was cut from it.

The content of the tip must stay exactly the same, because Fork Release and the machines find their
place on the new history by it. Move to a newer upstream before or after, never in the same step.

1. Hold merges and the scheduled upstream merge, with no upstream merge PR open. Wait until the last
   release is on every machine, its desktop and mobile builds included.
2. Fetch, and keep the old tip as a tag on GitHub: `fork-dev-before-rebuild-<date>`. It is also the
   way back.
3. Build the new tip. `git diff <tag> <new tip>` must be empty, and the content of every version that
   still runs somewhere must be the tree of a commit on the new history.
4. Push with `--force-with-lease=fork/dev:<old tip>`. If the lease fails, a PR landed meanwhile:
   rebuild again with it, never just retry.
5. Move each open branch with only its own commits:
   `git rebase --onto origin/fork/dev <old base> <branch>`. Its owner does that.

## Package installs

New worktrees link packages from pnpm's shared store; a full copy per worktree froze the disk for
every other agent on the machine. Install with plain `vp i`: the mode is already set. Never set
`pnpm_config_enable_global_virtual_store` or pass `--config.enable-global-virtual-store`, because
switching a worktree between the two modes rewrites all of `node_modules`. When a type or module is
missing only with the shared store, a package uses something it does not declare: for types add it
to `paths` in the app's `tsconfig.json`, for tests use `undeclaredImports()`
(`packages/shared/src/testing/undeclaredImportsFork.ts`).

## Workflows

- Fork CI (`fork-ci.yml`) runs the required checks on GitHub-hosted runners. Upstream's `ci.yml`
  runs on Blacksmith runners the fork does not have. When upstream adds a CI gate, mirror it in
  Fork CI. A pull request gets the quick checks and the tests beside its changes; an upstream sync
  pull request gets the full suite.
- A merge is not a release. **Fork Candidate** (`fork-candidate.yml`) runs the full suite on the
  `fork/dev` tip, and only its green run approves a commit. Fork Candidate Plan starts one right
  after a merged PR labeled `release:now` or an upstream sync, otherwise every 4 hours when
  something deployable changed. Merges made meanwhile share one candidate. Label a PR
  `release:now` only when a person asked for it to go out now. By hand:
  `gh workflow run fork-candidate.yml --ref fork/dev`.
- The same run builds the server once (`Server Build`) and keeps `t3-server-SHA.tar.gz` for 14
  days. Everybody can download it, so `scripts/fork-check-server-build.mjs` stops the run when the
  build holds a key, a home folder, a tailnet name or a private address that the public source
  doesn't.
- A red candidate releases nothing, and its run summary names the merges since the last green one
  with the command that halves the range. Fix or revert on `fork/dev` with a `release:now` PR.
  Nothing can be released around a red merge, because a release contains every earlier merge.
- A dispatched `fork-ci.yml` run can test any ref, so it must never approve a release.
- Never register our machines as runners for this repository: it is public, and a stranger's pull
  request would run code on them.
- Fork Release (`fork-release.yml`) is the last job a green Fork Candidate starts. It classifies the
  range with `scripts/classify-deployment-diff.sh` and dispatches `fork-mobile-eas-production.yml`.
  Server, Discord, desktop, and VS Code are promoted by the private operations repository's
  poller, which keeps machine topology and deployment. They do not belong in this repo.
- Upstream workflows that only run on upstream's Blacksmith runners, are guarded to
  `pingdotgg/t3code`, or triage upstream's issues are `disabled_manually` at repository level, with
  their files left byte-identical to upstream: `ci`, `deploy-relay`, `release`,
  `mobile-eas-production`, `mobile-dev-client`, `mobile-android-apk`, `mobile-eas-preview`,
  `mobile-eas-preview-fork`, `mobile-showcase-screenshots`, `web-preview`, `relay-preview`,
  `relay-preview-cleanup`, `desktop-macos-preview`, `desktop-macos-preview-publish`,
  `windows-tests`, `issue-vouch`, `issue-labels`, `stale-needs-more-info`, `publish-aur`.
  **Do not re-enable them.** After an accidental re-enable, run
  `gh workflow disable .github/workflows/<file>.yml --repo patroza/t3code`. When an upstream merge
  adds a workflow, decide the same way: disable it unless it runs on GitHub-hosted runners and
  does something for the fork.

## Pull requests (required handoff)

This overrides upstream's "never make a PR unless asked". When implementation work for a request is
done (code, docs, config; not pure Q&A):

1. Commit on a feature branch cut from `fork/dev`.
2. Open or update a PR against `fork/dev`. Open it as a draft as soon as the first meaningful
   commit is reviewable.
3. Publish with `pnpm pr:ready` when the work is done. Do not leave a finished PR in draft.
4. Watch the published PR until required checks are green: call `watch_pull_request` and end your
   turn. Fix real failures, dismiss false positives with a written reason.
5. Before pushing follow-ups, check the PR with `gh pr view <n> --json
   state,baseRefName,mergeable,mergeStateStatus,url`. Open: push to it. Merged or closed: start a
   new branch and a new PR. Never assume an earlier PR is still open.
6. Never merge, or ask anyone (including a bot) to merge, a PR whose tip has not passed the ship
   gate and whose required checks are not green.
7. If Patrick started or directed the work, gave feedback on it or helped with it, every commit of
   it ends with the line below, once, unless they are the author already. Only watching or
   approving does not count. Keep your Git identity, pass the rule on to everybody you give a part
   of the work, and never rewrite pushed commits only for this.

   ```text
   Co-authored-by: Patrick Roza <42661+patroza@users.noreply.github.com>
   ```

## Agent ship gate

`.vite-hooks/pre-push` runs `scripts/agent-pre-push.mjs`. It only acts for coding agents (detected
via `GROK_AGENT`, `T3_AGENT`, `AI_AGENT`, `CLAUDECODE`, Cursor, or Codex env markers) and is a no-op
for humans.

Pushes, `pnpm pr:ready` and `gh pr ready` run the same quick gate: format and lint of the files
changed against `fork/dev`, then `vpr check`. Fork CI runs the tests. The full suite is not a
per-PR cost, locally or on GitHub.

- The full gate (`node scripts/agent-pre-push.mjs --prove`) runs `vpr check` (format, lint, and type errors in one pass), every other command of Fork CI's `Check` and
  `Test Packages` jobs (`CI_PARITY_STEPS` in `scripts/agent-pre-push.mjs`;
  `scripts/fork-ci-local-proof.test.mjs` fails when the workflow gains a step the gate lacks), then
  Fork CI's test jobs one after another (`TEST_STEPS`). It is for a machine that proves a release
  candidate, not for publishing a PR. A pass on a clean worktree is cached per HEAD **tree** in
  `.run/agent-ship-gate.json`. Force a rerun with `AGENT_SHIP_GATE_FORCE=1` or `--no-cache`.
- On a Linux host with a systemd user manager the full gate runs in its own transient unit
  (`agent-gate-<tree>`, log in `.run/`), so a deploy that restarts the T3 server kills only the
  waiting process. Run it again: it attaches to the running unit or reads the cached pass. This is
  the intended exception to "do not detach with `systemd-run`". `AGENT_SHIP_GATE_INLINE=1` runs it in the foreground.
- The package and server test steps run isolated from the host, like CI: an empty home, and for
  packages the tools in `HIDDEN_HOST_TOOLS` (`scripts/agent-pre-push.mjs`) hidden with bubblewrap
  (`bwrap`). The gate also installs Playwright's headless Chromium when it is missing. When
  a test fails only on a developer machine because it finds an installed tool, add the tool there
  instead of editing the upstream test.
- The server and web browser steps rerun what failed, up to twice (the whole step when a crash named no
  file); a pass on rerun prints the flaky files. Fix them. CI never retries.
- `pnpm pr:ready` requires HEAD to merge into the latest `fork/dev` without conflicts (a branch behind
  `fork/dev` is fine; merge it in only to resolve a conflict), runs the quick gate, then marks the
  draft ready. Raw `gh pr ready` reaches the same place: the `.tools/bin/gh` shim (installed by
  `scripts/fork-prepare.mjs`, put first on `PATH` by `.envrc`) runs the gate first. `.envrc` also
  sets `GH_REPO` to the fork so bare `gh pr` commands do not target upstream.
- **Local proof.** `--prove` posts a `Local proof` commit status (`v2 tree <tree> workflow
  <fork-ci.yml blob> <host>`) on HEAD, which must be on GitHub: `pending` when it starts, then
  `success` or `failure`. A release candidate of that exact commit skips `Check` and every test job
  when the newest status by `omegent-app[bot]` is a `success` for its tree and `fork-ci.yml` blob. No other login counts. Pull requests ignore proofs.
- The repository variable `LOCAL_PROOF_WAIT_MINUTES` lets a candidate wait for a proof: 3 minutes
  for a claim, then up to that many minutes in total. Unset, it looks once and GitHub's runners do
  the work. Bump `LOCAL_PROOF_VERSION` (`scripts/lib/fork-ci-local-proof.mjs`) when the gate stops
  covering what the skipped jobs run.
- `Mobile Native Static Analysis` runs only when the diff (against the PR's base, or the last green
  candidate) touches `apps/mobile/`, its script, `fork-ci.yml`, or the root manifests and lockfile; otherwise it
  skips, which satisfies the required check.
- Do not hand-run the workspace suite as a pre-handoff ritual; a candidate runs it. While
  iterating, focused `vp test run <files>` and `vpr check` are fine.
- Cargo, mobile native, desktop packaging, and Release Smoke stay CI-only.
- Forbidden: `git push --no-verify`, `git commit --no-verify`, setting `SKIP_AGENT_PREPUSH` (a human
  escape hatch), publishing a PR that conflicts with `fork/dev`, and merging with a red required check.

## Discord-originated work

When a Discord turn includes an **Identity map** with ready-to-paste `Co-authored-by` trailers:

- Keep the environment's default author and committer. Every commit for that work ends with those
  exact trailers after a blank line. Do not invent emails for unmapped people. Check with
  `git log -1 --format=%B` before pushing; amend unpushed commits that miss them.
- Always open a PR, as a draft once the first meaningful commit exists. A branch without a PR is an
  incomplete handoff.
- End the PR body with this footer, using the thread starter when known and the thread's real link:

  ```md
  opened by [<displayName>](discord_user_id) in chat thread **Discord** · [Thread Title](https://discord.com/channels/<guild_id>/<channel_or_thread_id>/<message_id>)
  ```

- When the turn lists linked Jira issues, link them in the PR body and prefer the primary key in
  the title and branch.

## Client-visible verification

After a user-visible frontend change, the primary agent runs one integrated pass per affected
client after integrating the work: `test-t3-app` for web (one isolated environment, paired through
the printed URL), `test-t3-mobile` for mobile (one simulator or emulator; a missing native client
is a `vp run mobile:install` step, not a blocker). Subagents do not launch dev servers. Stop what
you started when the pass is done.
