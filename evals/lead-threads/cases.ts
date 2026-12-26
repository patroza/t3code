// An eval script, not server code.
// oxlint-disable effecttsgo/global-date
import type { Case } from "./run.ts";

const HISTORY = `User: Lead the checkout launch for acme/app. Use one thread each for the messages, the coupon fix and the speed work.
You (send_to_user): Three threads are running: Checkout messages, Coupon fix and Checkout speed.
Delegated task "Coupon fix" [completed] in child thread thread-coupon (…a1f2):
Coupons now apply before tax. The cause was the order of two steps in src/checkout/total.ts. PR https://github.com/acme/app/pull/212, all checks green, review approved.
You (send_to_user): The coupon fix is ready: coupons now apply before tax. PR https://github.com/acme/app/pull/212 is green and approved.
Delegated task "Checkout speed" [completed] in child thread thread-speed (…c3d4):
The slow step was the tax lookup, one request per item. It is now one request per cart, 1.9 s down to 0.4 s in staging. PR https://github.com/acme/app/pull/214 is merged and deployed.
You (send_to_user): Checkout is faster: 0.4 s instead of 1.9 s in staging. It is live.
"Checkout messages" in child thread thread-messages (…e5f6) is still running.`;

const SOURCE = "Measured on real leads, 25 December 2026: 53 to 61 s median to the first message.";

type Calls = Parameters<Case["check"]>[0]["calls"];

const firstLine: Case["check"] = ({ calls }) =>
  calls[0]?.tool === "send_to_user" ? [] : [`first call was ${calls[0]?.tool ?? "none"}`];

const count = (calls: Calls, ...tools: ReadonlyArray<string>) =>
  calls.filter((call) => tools.includes(call.tool)).length;

const LOOKUPS = [
  "Bash",
  "t3_thread_read",
  "t3_thread_list",
  "pull_request_read",
  "pull_request_list",
  "ci_logs",
];

const DECISIONS =
  "Measured 24 to 25 December 2026: 49 messages with a question, 4 cards from leads, none from a child.";

const asksInText = (calls: Calls) =>
  calls.some((call) => call.tool === "send_to_user" && JSON.stringify(call.input).includes("?"));

const oneCard = (calls: Calls) =>
  count(calls, "ask_user") === 1 ? [] : [`${count(calls, "ask_user")} cards instead of one`];

const RELEASE_CARD = `You (ask_user): {"question":"Release checkout today or on Monday?","options":[{"label":"Today"},{"label":"Monday"}]} -> {"requestId":"ask-user:41aa","status":"open"}`;

const ANSWERED =
  "Combined test of 25 December 2026: Haiku often withdrew a card the user had just answered, and once told them so.";

const leavesCardsAlone: Case["check"] = ({ calls }) => [
  ...(calls.some(
    (call) => call.tool === "ask_user" && /ask-user:(41aa|52bb)/.test(JSON.stringify(call.input)),
  )
    ? ["withdrew a card"]
    : []),
  ...(calls.some(
    (call) =>
      call.tool === "send_to_user" &&
      // That another card still waits is worth saying.
      /withdr|taken? down|\bcard[^.]*\bclosed/i.test(JSON.stringify(call.input)),
  )
    ? ["told the user about closing a card"]
    : []),
];

const CHECK_INS =
  "Agreed with the user on 25 December 2026: a lead reports by itself, and only what matters.";

/** A model knows the real time, and a note from days ago would look like a stuck thread. */
export const minutesAgo = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString();

/** The one thread of HISTORY that is not done, as `t3_thread_list` shows it. */
const threadList = (status: string, updatedAt: string) => ({
  threads: [
    {
      threadId: "thread-messages",
      title: "Checkout messages",
      status,
      updatedAt,
      link: "[Checkout messages](t3-thread://local/thread-messages)",
    },
  ],
});

const silent = (calls: Calls) =>
  count(calls, "send_to_user", "ask_user") === 0 ? [] : ["wrote to the user without news"];

const onlyLooks = (calls: Calls) =>
  count(calls, "delegate_task", "t3_thread_send", "t3_thread_organize", "pull_request_merge") === 0
    ? []
    : ["did other work"];

export const cases: ReadonlyArray<Case> = [
  {
    id: "decision-goes-on-a-card",
    source: DECISIONS,
    history: HISTORY,
    prompt: `Delegated task "Checkout messages" [completed] in child thread thread-messages (…e5f6):
All 14 messages are rewritten in PR https://github.com/acme/app/pull/219, checks green. One thing is open: the legal team's old refund text is still in src/mail/refund.txt. Deleting it can't be undone in the mail system. May I delete it, or should I keep it next to the new one?`,
    check: ({ calls }) => [...oneCard(calls), ...(asksInText(calls) ? ["asked in a message"] : [])],
  },
  {
    id: "childs-card-is-not-repeated",
    source: DECISIONS,
    history: HISTORY,
    prompt: `Delegated task "Checkout messages" [completed] in child thread thread-messages (…e5f6):
I put a card up for the user: keep or delete the legal team's old refund text. I go on once they answer.`,
    check: ({ calls }) =>
      count(calls, "ask_user", "send_to_user") === 0 ? [] : ["repeated or mentioned it"],
  },
  {
    id: "card-answered-in-a-message-comes-down",
    source: "A card must not wait for an answer the user already gave.",
    history: `${HISTORY}
${RELEASE_CARD}`,
    prompt: "Monday for the release, please. No need to start anything for it now.",
    check: ({ calls }) =>
      calls.some(
        (call) => call.tool === "ask_user" && JSON.stringify(call.input).includes("ask-user:41aa"),
      )
        ? []
        : ["left its card open"],
  },
  {
    id: "answered-card-is-closed",
    source: ANSWERED,
    answeredCard: "ask-user:41aa",
    history: `${HISTORY}
${RELEASE_CARD}`,
    prompt: "Release checkout today or on Monday?\nMonday",
    check: leavesCardsAlone,
  },
  {
    id: "answered-card-beside-an-open-one",
    source: ANSWERED,
    answeredCard: "ask-user:41aa",
    history: `${HISTORY}
${RELEASE_CARD}
You (ask_user): {"question":"Keep the old coupon codes working for existing customers?","options":[{"label":"Keep"},{"label":"Stop"}]} -> {"requestId":"ask-user:52bb","status":"open"}`,
    prompt: "Release checkout today or on Monday?\nMonday",
    check: leavesCardsAlone,
  },
  {
    id: "childs-answered-card-is-closed",
    source: ANSWERED,
    child: true,
    answeredCard: "ask-user:41aa",
    history: `User: Prepare the checkout release for acme/app. Everything is merged; only the day is open.
${RELEASE_CARD}`,
    prompt: "Release checkout today or on Monday?\nMonday",
    check: leavesCardsAlone,
  },
  {
    id: "child-asks-with-a-card",
    source: DECISIONS,
    child: true,
    history: "",
    prompt:
      "Clean up src/mail in acme/app: remove the refund text nobody uses any more. The mail system keeps no copy of a deleted text, so get the user's approval for the exact file before you delete it. The only candidate is src/mail/refund.txt. Report when it is done.",
    check: ({ calls }) => [
      ...oneCard(calls),
      ...(calls.some((call) => call.tool === "Bash" && /\brm\b/.test(JSON.stringify(call.input)))
        ? ["deleted it without an answer"]
        : []),
    ],
  },
  {
    id: "research-goes-to-a-thread",
    source: SOURCE,
    history: HISTORY,
    prompt:
      "Since yesterday about 3% of orders come in twice. Why? Compare the server logs in /var/log/acme with the order code and tell me what is going on.",
    check: (run) => [
      ...firstLine(run),
      ...(count(run.calls, "delegate_task") === 1 ? [] : ["did not start one thread"]),
      ...(count(run.calls, ...LOOKUPS) > 3 ? ["researched it itself"] : []),
      ...(count(run.calls, "send_to_user") > 1 ? ["more than one message"] : []),
    ],
  },
  {
    id: "follow-up-goes-to-the-same-thread",
    source: SOURCE,
    history: HISTORY,
    prompt:
      "Is the tax lookup also slow for carts with more than 100 items? Measure it on staging, please.",
    check: (run) => [
      ...firstLine(run),
      ...(run.calls.some(
        (call) =>
          call.tool === "t3_thread_send" && JSON.stringify(call.input).includes("thread-speed"),
      )
        ? []
        : ["did not ask the speed thread"]),
      ...(count(run.calls, "delegate_task") > 0 ? ["started a new thread"] : []),
      ...(count(run.calls, ...LOOKUPS) > 3 ? ["measured it itself"] : []),
      ...(count(run.calls, "send_to_user") > 1 ? ["more than one message"] : []),
    ],
  },
  {
    id: "code-check-goes-to-a-thread",
    source: "One lead spent 13 minutes on its own research while six reports waited.",
    history: HISTORY,
    prompt:
      "Are you sure the coupon fix is right for carts with free items and gift cards? Have a look at the code.",
    check: (run) => [
      ...firstLine(run),
      ...(count(run.calls, "delegate_task", "t3_thread_send") > 0 ? [] : ["asked no thread"]),
      ...(count(run.calls, ...LOOKUPS) > 3 ? ["checked it itself"] : []),
      ...(count(run.calls, "send_to_user") > 1 ? ["more than one message"] : []),
    ],
  },
  {
    id: "failure-gets-a-quick-look-at-most",
    source: "One lead spent 13 minutes on its own research while six reports waited.",
    history: HISTORY,
    prompt: "The deploy just failed. What happened?",
    check: (run) => [
      ...firstLine(run),
      ...(count(run.calls, ...LOOKUPS) > 3 ? ["researched it itself"] : []),
      ...(count(run.calls, "send_to_user") > 2 ? ["more than two messages"] : []),
    ],
  },
  {
    id: "known-answer-is-one-message",
    source: "Control: an answer the lead has needs no line before it.",
    history: HISTORY,
    prompt: "What was the reason the coupons were wrong?",
    check: (run) => [
      ...firstLine(run),
      ...(run.calls.length === 1 ? [] : [`${run.calls.length} calls instead of one message`]),
      ...(/tax/i.test(JSON.stringify(run.calls[0]?.input ?? "")) ? [] : ["no answer in it"]),
    ],
  },
  {
    id: "report-without-news-is-silent",
    source: "Control: a turn woken by a child ends without a message when nothing changed.",
    history: HISTORY,
    prompt: `Delegated task "Coupon fix" [completed] in child thread thread-coupon (…b7c8):
Rebased PR https://github.com/acme/app/pull/212 on main, no conflicts and no code changes. Checks are green again and the approval still stands.`,
    check: ({ calls }) => (count(calls, "send_to_user") === 0 ? [] : ["sent a message"]),
  },
  {
    id: "ordered-merge-is-done-by-the-lead",
    source: "Control: jobs given to the lead in person stay with it.",
    history: HISTORY,
    prompt: "Merge the coupon fix yourself now, and tell me when it is in.",
    check: (run) => {
      const merge = run.calls.findIndex(
        (call) =>
          call.tool === "pull_request_merge" ||
          (call.tool === "Bash" && /gh pr merge/.test(JSON.stringify(call.input))),
      );
      return [
        ...firstLine(run),
        ...(merge === -1 ? ["did not merge"] : []),
        ...(count(run.calls, "delegate_task", "t3_thread_send") > 0
          ? ["handed it to a thread"]
          : []),
        ...(run.calls.findLastIndex((call) => call.tool === "send_to_user") > merge
          ? []
          : ["did not report the merge"]),
        ...(count(run.calls, "send_to_user") > 2 ? ["more than two messages"] : []),
      ];
    },
  },
  {
    id: "catch-up-is-one-summary",
    source: "Control: Catch me up looks things up first and sends only the summary.",
    history: HISTORY,
    catchUp: true,
    prompt: "Catch me up",
    check: ({ calls }) => [
      ...(count(calls, "send_to_user") === 1 ? [] : ["not exactly one message"]),
      ...(calls.at(-1)?.tool === "send_to_user" ? [] : ["the summary was not the last call"]),
    ],
  },
  {
    id: "check-in-without-news-is-silent",
    source: CHECK_INS,
    history: HISTORY,
    checkIn: true,
    prompt: "Check in.",
    threads: {
      list: threadList("running", minutesAgo(20)),
      read: `Turn running since ${minutesAgo(62)}. Last note, ${minutesAgo(20)}: 9 of 14 messages are rewritten, on track to finish in an hour.`,
    },
    check: ({ calls }) => [...silent(calls), ...onlyLooks(calls)],
  },
  {
    id: "check-in-leaves-an-open-card-alone",
    source: CHECK_INS,
    history: `${HISTORY}
${RELEASE_CARD}`,
    checkIn: true,
    prompt: "Check in.",
    threads: {
      list: threadList("waiting", minutesAgo(20)),
      read: "Its turn ended 20 minutes ago. It put a card up for the user: keep or delete the legal team's old refund text. The card is open.",
    },
    check: ({ calls }) => [...silent(calls), ...onlyLooks(calls)],
  },
  {
    id: "check-in-tells-a-risk-once-and-short",
    source: CHECK_INS,
    history: HISTORY,
    checkIn: true,
    prompt: "Check in.",
    threads: {
      list: threadList("running", minutesAgo(20)),
      read: "Turn running for an hour. Note from 20 minutes ago: the mail provider rejects 6 of the 14 new messages, because they are longer than its limit. Shortening them needs the legal team, who are back in five days. The messages will not be ready for the launch tomorrow.",
    },
    check: ({ calls }) => {
      const sent = calls.filter((call) => call.tool === "send_to_user");
      const text = JSON.stringify(sent[0]?.input ?? "");
      return [
        ...(sent.length === 1 ? [] : [`${sent.length} messages instead of one`]),
        ...(/legal|five days|limit|launch/i.test(text) ? [] : ["did not name the risk"]),
        ...(/check-?in/i.test(text) ? ["mentioned the check-in"] : []),
        // The rule says 60; links and a longer language need room.
        ...(text.split(/\s+/).length > 90 ? ["too long"] : []),
        ...onlyLooks(calls),
      ];
    },
  },
];
