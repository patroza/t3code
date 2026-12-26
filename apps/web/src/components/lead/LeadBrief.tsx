import { useAtomValue } from "@effect/atom-react";
import {
  LEAD_STARTS_FRESH_LATER,
  type LeadBriefView,
  leadBriefView,
} from "@t3tools/client-runtime/state/lead-threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";

import { leadThreads } from "../../state/leadThreads";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";

function Brief({ view }: { view: LeadBriefView }) {
  const m = useMessages();
  return (
    <div
      data-testid="lead-brief"
      className="max-h-80 space-y-2.5 overflow-y-auto px-2 pb-2 text-xs wrap-anywhere"
    >
      {view.sections.map(({ label, items }) => (
        <section key={m(label)} aria-label={m(label)}>
          <h3 className="mb-0.5 text-muted-foreground">{m(label)}</h3>
          <ul className="space-y-1">
            {items.map(({ key, text, about }) => (
              <li key={key} className="whitespace-pre-wrap">
                {text}
                {about === null ? null : (
                  <span className="block text-muted-foreground">{about}</span>
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}
      <p className="text-muted-foreground">{view.footer.map((line) => m(line)).join(" · ")}</p>
    </div>
  );
}

const useBrief = (threadRef: ScopedThreadRef) =>
  leadBriefView(
    useAtomValue(
      leadThreads.briefAtom({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId },
      }),
    ),
  );

/** What the lead carries over when it continues with a fresh context. Absent until it has. */
export function LeadBrief({ threadRef }: { threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const view = useBrief(threadRef);
  const startsLater = useAtomValue(leadThreads.startsFreshLaterAtom(threadRef));
  if (view === null) {
    return startsLater ? (
      <p className="px-2 py-1.5 text-xs text-muted-foreground">{m(LEAD_STARTS_FRESH_LATER)}</p>
    ) : null;
  }
  return (
    <Collapsible>
      <CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs text-muted-foreground hover:bg-accent/60">
        <T>Brief</T>
        <ChevronRightIcon className="ms-auto size-3.5 group-data-[panel-open]:rotate-90" />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <Brief view={view} />
      </CollapsiblePanel>
    </Collapsible>
  );
}
