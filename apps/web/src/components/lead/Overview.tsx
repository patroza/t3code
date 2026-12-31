import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  type Overview,
  OVERVIEW_GROUP_SIZE,
  OVERVIEW_GROUPS,
  OVERVIEW_MACHINES_LABEL,
  overviewDetails,
  type OverviewRow,
} from "@t3tools/client-runtime/state/lead-row";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useMessages } from "gt-react";
import { useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { useLeadProjectIndex } from "../../state/leadThreads";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { RelativeTimeLabel } from "../sidebar/SidebarThreadRow";
import { Button } from "../ui/button";
import { LeadProjectStack } from "./LeadRow";
import { GROUP_HEADING_CLASS_NAME, LeadChildRow } from "./LeadThreadPanel";

type OpenThread = (thread: ScopedThreadRef) => void;

function Row({ row, onOpen }: { row: OverviewRow; onOpen: OpenThread }) {
  const m = useMessages();
  const projects = useLeadProjectIndex();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  return (
    <li data-entry={threadKey(row.thread)}>
      <LeadChildRow
        child={row}
        details={overviewDetails(row, projects, m, (iso) =>
          formatDateTimeTimestamp(iso, timestampFormat),
        )}
        leading={row.project === null ? <LeadProjectStack threadRef={row.thread} /> : null}
        trailing={
          row.at === null ? null : (
            <time dateTime={row.at} className="shrink-0 text-muted-foreground tabular-nums">
              <RelativeTimeLabel timestamp={row.at} />
            </time>
          )
        }
        onOpen={() => onOpen(row.thread)}
      />
    </li>
  );
}

function Group({
  label,
  rows,
  onOpen,
}: {
  label: string;
  rows: ReadonlyArray<OverviewRow>;
  onOpen: OpenThread;
}) {
  const [showsAll, setShowsAll] = useState(false);
  if (rows.length === 0) return null;
  const shown = showsAll ? rows : rows.slice(0, OVERVIEW_GROUP_SIZE);
  return (
    <section aria-label={label}>
      <h3 className={GROUP_HEADING_CLASS_NAME}>
        <span>{label}</span>
        <span className="tabular-nums">{rows.length}</span>
      </h3>
      <ul>
        {shown.map((row) => (
          <Row key={threadKey(row.thread)} row={row} onOpen={onOpen} />
        ))}
      </ul>
      {shown.length < rows.length ? (
        <Button size="xs" variant="ghost" onClick={() => setShowsAll(true)}>
          <T>Show all</T>
        </Button>
      ) : null}
    </section>
  );
}

/** What is going on, below what needs the user. A group without threads takes no room. */
export function OverviewGroups({ overview, onOpen }: { overview: Overview; onOpen: OpenThread }) {
  const m = useMessages();
  return (
    <>
      {OVERVIEW_GROUPS.map(({ key, label }) => (
        <Group key={key} label={m(label)} rows={overview[key]} onOpen={onOpen} />
      ))}
      {overview.machines.length === 0 ? null : (
        <section aria-label={m(OVERVIEW_MACHINES_LABEL)}>
          <h3 className={GROUP_HEADING_CLASS_NAME}>
            <span>{m(OVERVIEW_MACHINES_LABEL)}</span>
            <span className="tabular-nums">{overview.machines.length}</span>
          </h3>
          <ul className="flex flex-col gap-1">
            {overview.machines.map(({ environmentId, label, status, leads }) => (
              <li key={environmentId}>
                <p className="flex min-w-0 items-baseline gap-2 px-2 py-1 text-sm/4">
                  <span className="truncate font-medium">{label}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{status(m)}</span>
                </p>
                {leads.length === 0 ? null : (
                  <ul>
                    {leads.map(({ thread, title }) => (
                      <li key={threadKey(thread)} data-entry={threadKey(thread)}>
                        <LeadChildRow
                          child={{ title, mark: null, receded: true }}
                          details=""
                          onOpen={() => onOpen(thread)}
                        />
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
