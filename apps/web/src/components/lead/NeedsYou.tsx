import { useAtom, useAtomMount, useAtomValue } from "@effect/atom-react";
import {
  type NeedsYouEntry,
  overviewLabel,
  waitingSinceLabel,
} from "@t3tools/client-runtime/state/lead-threads";
import { snoozedLabel, snoozedShownAtom } from "@t3tools/client-runtime/state/question-snooze";
import { cardAnswersAtom, lateOf } from "@t3tools/client-runtime/state/card-answer-state";
import { answerBoxOf } from "@t3tools/client-runtime/state/card-answer-box";
import { cardRefusalAtom } from "@t3tools/client-runtime/state/card-answers";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { entryPlace } from "@t3tools/client-runtime/state/question-place";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type HistoryState, useLocation, useRouter } from "@tanstack/react-router";
import { T, useMessages } from "gt-react";
import {
  AlarmClockIcon,
  ChevronDownIcon,
  CircleHelpIcon,
  Clock3Icon,
  LayoutListIcon,
  WaypointsIcon,
} from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { rememberList } from "../../state/cardAnswerDraftsFork";
import { cardAnswers } from "../../state/cardAnswersFork";
import { leadFamiliesAtom, leadThreads, overviewAtom } from "../../state/leadThreads";
import { textDirection } from "../../textDirection";
import { formatChatTimestampTooltip } from "../../timestampFormat";
import { buildThreadRouteParams } from "../../threadRoutes";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { ChildApproval } from "../chat/ChildThreadApprovals";
import { DialogWindow } from "../DialogWindow";
import { RelativeTimeLabel } from "../sidebar/SidebarThreadRow";
import { Button, InlineButton } from "../ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebarMobile } from "../ui/sidebar";
import { LateAnswers } from "./LateAnswers";
import { GROUP_HEADING_CLASS_NAME } from "./LeadThreadPanel";
import { QuestionCard, WaitCard } from "./LeadThreadQuestions";
import { needsYouOpeningAtom, openNeedsYou } from "./needsYouOpening";
import { OverviewGroup } from "./Overview";
import { ApprovalHeading, openAtQuestion } from "./QuestionPlace";
import { SnoozedUntil } from "./SnoozeQuestion";

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** The list was open here, scrolled this far, and left by this entry: Back opens it again. */
    needsYouLeft?: { readonly scroll: number; readonly key: string } | undefined;
  }
}

/** First in the row above the thread list: the way to the overview, with how much waits for the user. */
export function NeedsYouButton() {
  const m = useMessages();
  const count = useAtomValue(leadThreads.needsYouButtonAtom);
  const onlySnoozed = useAtomValue(leadThreads.onlySnoozedCountAtom);
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const label = overviewLabel(count, onlySnoozed, m);
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <Button
          size="sm"
          variant="ghost"
          aria-label={label}
          data-testid="needs-you"
          onClick={() => {
            if (isMobile) setOpenMobile(false);
            openNeedsYou();
          }}
        />
      }
    >
      {count === null ? (
        <LayoutListIcon className="text-muted-foreground" />
      ) : count === 0 ? (
        onlySnoozed > 0 ? (
          <AlarmClockIcon className="text-muted-foreground" />
        ) : (
          <Clock3Icon className="text-muted-foreground" />
        )
      ) : (
        <CircleHelpIcon className="fill-warning text-sidebar" />
      )}
      {count !== null && count > 0 ? (
        <span className="tabular-nums">{count}</span>
      ) : onlySnoozed > 0 ? (
        <span className="text-muted-foreground tabular-nums">{onlySnoozed}</span>
      ) : null}
    </SharedTooltipTrigger>
  );
}

function WaitingSince({ since }: { since: string }) {
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const exact = m(waitingSinceLabel(formatChatTimestampTooltip(since, timestampFormat, m)));
  return (
    <SharedTooltipTrigger
      label={exact}
      render={<time dateTime={since} className="ms-auto shrink-0 ps-2 tabular-nums" />}
    >
      <span aria-hidden>
        <RelativeTimeLabel timestamp={since} />
      </span>
      <span className="sr-only">{exact}</span>
    </SharedTooltipTrigger>
  );
}

function Entry({
  entry,
  onOpenLead,
  onOpenQuestion,
  onAnswerManually,
}: {
  entry: NeedsYouEntry;
  onAnswerManually: (entry: NeedsYouEntry, questionId: string) => void;
  onOpenLead: (lead: ScopedThreadRef) => void;
  /** Goes to the thread that asks, where it asked. */
  onOpenQuestion: () => void;
}) {
  const { lead, card, approval, since, until } = entry;
  const requestId = (approval ?? card.question)?.requestId;
  return (
    <li data-entry={entry.key}>
      <div className="mb-1 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground empty:hidden">
        {lead === null ? null : (
          <>
            <WaypointsIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="flex min-w-0" dir={textDirection(lead.title)}>
              <InlineButton
                className="max-w-full"
                touchTarget="padded"
                onClick={() => onOpenLead(lead.ref)}
              >
                <span className="truncate">{lead.title}</span>
              </InlineButton>
            </span>
          </>
        )}
        {until !== null && requestId !== undefined ? (
          <SnoozedUntil
            thread={card.thread}
            requestId={requestId}
            until={until}
            told={entry.told}
          />
        ) : since === null ? null : (
          <WaitingSince since={since} />
        )}
      </div>
      {approval !== null ? (
        <ChildApproval
          entry={{ thread: card.thread, title: card.title, approval }}
          onOpenThread={onOpenQuestion}
          heading={
            <ApprovalHeading
              entry={{ thread: card.thread, title: card.title, approval }}
              onShow={onOpenQuestion}
            />
          }
        />
      ) : card.question !== null ? (
        <QuestionCard
          child={card}
          request={card.question}
          onShowPlace={onOpenQuestion}
          onAnswerManually={(questionId) => onAnswerManually(entry, questionId)}
        />
      ) : (
        <WaitCard card={card} onShowPlace={onOpenQuestion} />
      )}
    </li>
  );
}

/** What the user put away, folded to its count, below what waits now. */
function Snoozed({ children }: { children: (entry: NeedsYouEntry) => ReactNode }) {
  const m = useMessages();
  const count = useAtomValue(leadThreads.snoozedCountAtom);
  const entries = useAtomValue(leadThreads.snoozedAtom);
  const [shown, setShown] = useAtom(snoozedShownAtom);
  if (count === 0) return null;
  return (
    <section data-testid="snoozed-area">
      <Button size="xs" variant="ghost" aria-expanded={shown} onClick={() => setShown(!shown)}>
        <AlarmClockIcon aria-hidden className="size-3.5 text-muted-foreground" />
        {m(snoozedLabel(count))}
        <ChevronDownIcon aria-hidden className={shown ? "size-3.5 rotate-180" : "size-3.5"} />
      </Button>
      {shown ? (
        <ul className="mt-2 flex flex-col gap-4 [&_kbd]:hidden">{entries.map(children)}</ul>
      ) : null}
    </section>
  );
}

const viewportOf = (list: HTMLElement | null) =>
  list?.closest('[data-slot="scroll-area-viewport"]') ?? null;

function Entries({
  left,
  listRef,
  onLeave,
}: {
  left: HistoryState["needsYouLeft"];
  listRef: RefObject<HTMLDivElement | null>;
  onLeave: () => void;
}) {
  const router = useRouter();
  const m = useMessages();
  const { entries, loading } = useAtomValue(leadThreads.needsYouAtom);
  useAtomMount(leadFamiliesAtom);
  const overview = useAtomValue(overviewAtom);
  const nothingElse = useAtomValue(leadThreads.needsYouButtonAtom) === null;
  const restoreRef = useRef(left?.scroll ?? null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the list to where it was left, once its cards are there
  useEffect(() => {
    if (loading || overview.loading || restoreRef.current === null) return;
    viewportOf(listRef.current)?.scrollTo({ top: restoreRef.current });
    restoreRef.current = null;
  }, [loading, overview.loading, listRef]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the browser's Back brings the list up over the thread that still answers
  useEffect(cardAnswers.leaveListed, []);
  const leave = (key: string, go: () => void) => {
    const { history } = router;
    const { href, state } = history.location;
    const scroll = viewportOf(listRef.current)?.scrollTop ?? 0;
    history.replace(href, { ...state, needsYouLeft: { scroll, key } });
    // The browser history would otherwise merge this with the visit that follows.
    history.flush();
    onLeave();
    go();
  };
  /** To where the message box can answer it. Sending or leaving there comes back to this list. */
  const answerManually = (entry: NeedsYouEntry, questionId: string) => {
    const { lead, card } = entry;
    const request = card.question;
    if (request === null) return;
    const { thread } = card;
    const { requestId } = request;
    const refused = appAtomRegistry.get(cardRefusalAtom(requestId)) !== null;
    const leadAsks = lead !== null && appAtomRegistry.get(leadThreads.composerAsksAtom(lead.ref));
    const box = answerBoxOf({ thread, lead: lead?.ref ?? null, leadAsks, requestId, refused });
    if (box !== null) cardAnswers.openBox(box, { thread, request, questionId, fromList: true });
    leave(entry.key, () => {
      rememberList(router);
      if (box === null || threadKey(box) === threadKey(thread)) {
        openAtQuestion(router, entryPlace(entry, Date.now()));
      } else {
        void router.navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(box),
        });
      }
    });
  };
  const row = (entry: NeedsYouEntry) => (
    <Entry
      key={entry.key}
      entry={entry}
      onOpenLead={(lead) =>
        leave(
          entry.key,
          () =>
            void router.navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(lead),
            }),
        )
      }
      onOpenQuestion={() =>
        leave(entry.key, () => openAtQuestion(router, entryPlace(entry, Date.now())))
      }
      onAnswerManually={answerManually}
    />
  );
  return (
    // Several questions are open at once, so a number key could not tell which one it answers.
    <BackgroundThreadContext value>
      <div ref={listRef} className="flex flex-col gap-4">
        {entries.length > 0 ? (
          <section>
            <h3 className={GROUP_HEADING_CLASS_NAME}>
              <T>Needs you</T>
            </h3>
            <ul className="flex flex-col gap-4 [&_kbd]:hidden">{entries.map(row)}</ul>
            {loading ? (
              <p className="pt-4 text-sm text-muted-foreground">
                <T>Loading…</T>
              </p>
            ) : null}
          </section>
        ) : loading || (nothingElse && overview.groups.length === 0) ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            {loading || overview.connecting ? (
              <T>Loading…</T>
            ) : (
              <T>Nothing is going on right now.</T>
            )}
          </p>
        ) : null}
        <Snoozed>{row}</Snoozed>
        {overview.groups.map((group) => (
          <OverviewGroup
            key={m(group.label)}
            group={group}
            onOpen={(thread) =>
              leave(
                threadKey(thread),
                () =>
                  void router.navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(thread),
                  }),
              )
            }
          />
        ))}
      </div>
    </BackgroundThreadContext>
  );
}

/** The root's hook: what waits for the user and what is going on, over whatever is open. */
export function NeedsYouDialogHost() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends the answers that still waited on this device when the app was closed
  useEffect(cardAnswers.start, []);
  const opening = useAtomValue(needsYouOpeningAtom);
  const late = useAtomValue(cardAnswersAtom, lateOf);
  const pathname = useLocation({ select: (location) => location.pathname });
  const [closed, setClosed] = useState({ opening, pathname });
  // Whatever was opened from the list, a thread, a workflow or a link in a question, is on top now.
  if (closed.pathname !== pathname) setClosed({ opening, pathname });
  const left = useLocation({ select: ({ state }) => state.needsYouLeft });
  const listRef = useRef<HTMLDivElement>(null);
  const { history } = useRouter();
  const open = opening !== closed.opening || left !== undefined;
  const leave = () => setClosed({ opening, pathname });
  const close = () => {
    leave();
    if (left === undefined) return;
    const { href, state } = history.location;
    history.replace(href, { ...state, needsYouLeft: undefined });
  };
  return (
    <DialogWindow open={open} onWindowClosed={close}>
      <Dialog open={open} onOpenChange={(next) => (next ? undefined : close())}>
        <DialogPopup
          className="max-w-xl"
          data-testid="needs-you-list"
          {...(left === undefined
            ? {}
            : {
                // The dialog's own choice is the first entry, which would scroll back up to it.
                initialFocus: () =>
                  [...(listRef.current?.querySelectorAll("[data-entry]") ?? [])]
                    .find((item) => item.getAttribute("data-entry") === left.key)
                    ?.querySelector<HTMLElement>("[data-testid=show-place], [data-receded]") ??
                  true,
              })}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Overview</T>
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <LateAnswers answers={late} />
            <Entries left={left} listRef={listRef} onLeave={leave} />
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </DialogWindow>
  );
}
