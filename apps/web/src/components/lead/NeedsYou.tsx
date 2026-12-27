import { useAtomValue } from "@effect/atom-react";
import {
  type NeedsYouEntry,
  needsYouLabel,
  waitingSinceLabel,
} from "@t3tools/client-runtime/state/lead-threads";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { T, useMessages } from "gt-react";
import { CircleHelpIcon, WaypointsIcon } from "lucide-react";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { leadThreads } from "../../state/leadThreads";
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
import { QuestionCard, WaitCard } from "./LeadThreadQuestions";

/** Counts the openings, so that the dialog can tell a new one from the one it closed. */
const openingAtom = Atom.make(0).pipe(Atom.keepAlive);

export const openNeedsYou = () =>
  appAtomRegistry.set(openingAtom, appAtomRegistry.get(openingAtom) + 1);

/** First in the row above the thread list: there only while something waits for the user, with how much. */
export function NeedsYouButton() {
  const m = useMessages();
  const count = useAtomValue(leadThreads.needsYouCountAtom);
  const { isMobile, setOpenMobile } = useSidebarMobile();
  if (count === 0) return null;
  const label = m(needsYouLabel(count));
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
      <CircleHelpIcon className="fill-warning text-sidebar" />
      <span className="tabular-nums">{count}</span>
    </SharedTooltipTrigger>
  );
}

type OpenThread = Parameters<typeof QuestionCard>[0]["onOpenThread"];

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

function Entry({ entry, onOpenThread }: { entry: NeedsYouEntry; onOpenThread: OpenThread }) {
  const { lead, card, approval, since } = entry;
  return (
    <li>
      {lead === null && since === null ? null : (
        <div className="mb-1 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          {lead === null ? null : (
            <>
              <WaypointsIcon aria-hidden className="size-3.5 shrink-0" />
              <span className="flex min-w-0" dir={textDirection(lead.title)}>
                <InlineButton
                  className="max-w-full"
                  touchTarget="padded"
                  onClick={() => onOpenThread(lead.ref.threadId, lead.ref.environmentId)}
                >
                  <span className="truncate">{lead.title}</span>
                </InlineButton>
              </span>
            </>
          )}
          {since === null ? null : <WaitingSince since={since} />}
        </div>
      )}
      {approval !== null ? (
        <ChildApproval
          entry={{ thread: card.thread, title: card.title, approval }}
          onOpenThread={onOpenThread}
        />
      ) : card.question !== null ? (
        <QuestionCard child={card} request={card.question} onOpenThread={onOpenThread} />
      ) : (
        <WaitCard card={card} onOpenThread={onOpenThread} />
      )}
    </li>
  );
}

function Entries() {
  const navigate = useNavigate();
  const { entries, loading } = useAtomValue(leadThreads.needsYouAtom);
  const openThread: OpenThread = (threadId, environmentId) => {
    if (environmentId === undefined) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams({ environmentId, threadId }),
    });
  };
  if (entries.length === 0) {
    return (
      <p className="py-6 text-center text-sm text-muted-foreground">
        {loading ? <T>Loading…</T> : <T>Nothing is waiting for you.</T>}
      </p>
    );
  }
  return (
    // Several questions are open at once, so a number key could not tell which one it answers.
    <BackgroundThreadContext value>
      <ul className="flex flex-col gap-4 [&_kbd]:hidden">
        {entries.map((entry) => (
          <Entry key={entry.key} entry={entry} onOpenThread={openThread} />
        ))}
      </ul>
    </BackgroundThreadContext>
  );
}

/** The root's hook: everything that waits for the user, over whatever is open. */
export function NeedsYouDialogHost() {
  const opening = useAtomValue(openingAtom);
  const pathname = useLocation({ select: (location) => location.pathname });
  const [closed, setClosed] = useState({ opening, pathname });
  // Whatever was opened from the list, a thread, a workflow or a link in a question, is on top now.
  if (closed.pathname !== pathname) setClosed({ opening, pathname });
  const open = opening !== closed.opening;
  const close = () => setClosed({ opening, pathname });
  return (
    <DialogWindow open={open} onWindowClosed={close}>
      <Dialog open={open} onOpenChange={(next) => (next ? undefined : close())}>
        <DialogPopup className="max-w-xl" data-testid="needs-you-list">
          <DialogHeader>
            <DialogTitle>
              <T>Needs you</T>
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <Entries />
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </DialogWindow>
  );
}
