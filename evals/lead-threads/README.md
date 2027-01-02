# Lead threads

Checks what a lead does first when a message reaches it: whether it answers the user before it works,
hands longer work to a thread, and stays silent when there is no news. It also checks that a decision
for the user goes on a card, from a lead and from a thread under it, that a command for the user is in
a code block, a long one before the card and not on it, and that a check-in stays silent
without news, and that the brief for a fresh context keeps the user's lasting wishes, what others
passed on and what was promised, and leaves out finished jobs, and that a lasting
wish about code is collected first, and gets a card for a rule only with evidence. Run it when
`LEAD_THREAD_INSTRUCTIONS`, `LEAD_CHILD_INSTRUCTIONS`, `leadCatchUpInstructions` or `leadCheckInInstructions` in `packages/shared/src/leadThreads.ts`
changes, the `words-to-a-thread-` cases when `heardNote` in `apps/server/src/orchestration-v2/LeadHeardFork.ts` does, the cases with a card when the description in `apps/server/src/mcp/AskUserTool.ts` does, and the `brief-` cases when `notePrompt` or `LeadNote` in
`apps/server/src/orchestration-v2/LeadBriefFork.ts` does. This eval belongs to the fork.

Each sample is one real turn of the installed `claude` CLI, with its own login. The model gets the
lead rules, T3's system text and T3's tool descriptions from this checkout. The tools and the shell
are fake and answer from a made-up project, so nothing runs. The CLI's own tools, hooks, `CLAUDE.md`
and memory are off.

## Run

```sh
cd evals
pnpm lead-threads --out runs/new
git show origin/fork/dev:packages/shared/src/leadThreads.ts > /tmp/old-rules.ts
pnpm lead-threads --rules /tmp/old-rules.ts --out runs/old
# Inside evals/, because it imports effect.
git show origin/fork/dev:apps/server/src/orchestration-v2/LeadBriefFork.ts > runs/old-brief.ts
pnpm lead-threads --brief runs/old-brief.ts --case brief-keeps-wishes-that-are-built --out runs/old-brief
```

- Flags: `--model <id>` (repeatable, default Opus 5.6 and Sonnet 5.6), `--case <id>` (repeatable),
  `--samples <n>` (default 5), `--concurrency <n>` (default 6), `--rules <file>` (another version of
  `leadThreads.ts`), `--brief <file>` (another version of `LeadBriefFork.ts`), `--baseline <results.ndjson>`.
- `results.ndjson` has every tool call, the last reply and the seconds until the first message. `summary.md` has the
  pass counts.
- Cost: the CLI login's quota, one short turn per sample.

`ask_user`, and the line T3 Code puts before a card's answer, are there with every version of the rules,
so a difference comes from the rules alone.
`--without-ask-user` leaves it out, as it was before the tool existed.

The conversation before the message is given as text, not as real earlier turns, and it is short. A
real lead's is long, so compare two versions of the rules rather than reading the seconds as what a
user waits.

## Add a case

Add an entry to `cases.ts`: the history, the message, and a check that returns the problems it finds
in the tool calls. None is a pass.
