import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import { leadFreshStartLabel, leadUpdatesLabel } from "@t3tools/client-runtime/state/lead-threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { T, useGT, useMessages } from "gt-react";
import { useContext } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { randomUUID } from "../../lib/utils";
import { leadThreads } from "../../state/leadThreads";
import { useEnvironmentScope } from "../../state/session";
import { formatDateTimeTimestamp, formatShortTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { leadCommandSucceeded } from "./leadThreadMenu";

const DAY_MS = 86_400_000;

function formatSince(at: number, timestampFormat: TimestampFormat): string {
  const iso = new Date(at).toISOString();
  return Date.now() - at < DAY_MS
    ? formatShortTimestamp(iso, timestampFormat)
    : formatDateTimeTimestamp(iso, timestampFormat);
}

function LeadFreshStartLine({ threadRef }: { threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const shown = useAtomValue(leadThreads.freshStartAtom(threadRef));
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  if (shown === null) return null;
  return (
    <div
      role="status"
      data-testid="lead-fresh-start"
      className="mb-2 px-3 text-sm text-muted-foreground"
    >
      {m(leadFreshStartLabel(shown, (at) => formatSince(at, timestampFormat)))}
    </div>
  );
}

/**
 * Says so when the lead starts fresh, or when updates its view leaves out do not reach it. On hold,
 * the composer has Resume.
 */
export function LeadUpdates({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const updates = useAtomValue(leadThreads.updatesAtom(threadRef));
  const setWorkShown = useAtomSet(leadThreads.workShownAtom(threadRef));
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  if (updates === null) return <LeadFreshStartLine threadRef={threadRef} />;
  const label = leadUpdatesLabel(updates, (at) => formatSince(at, timestampFormat));
  const deliver = async () => {
    const result = await leadThreads.deliverUpdates(registry, threadRef, randomUUID);
    leadCommandSucceeded(result, gt`Could not send queued message`);
  };
  return (
    <div
      role="status"
      data-testid="lead-updates"
      className="mb-2 flex items-center gap-1 px-3 text-sm text-muted-foreground"
    >
      <span className="min-w-0 flex-1 truncate">{m(label)}</span>
      {updates.kind === "stuck" ? (
        <>
          <Button size="xs" variant="ghost-muted" onClick={() => setWorkShown(true)}>
            <T>Show</T>
          </Button>
          {updates.canDeliver && canOperate ? (
            <Button size="xs" variant="ghost-muted" onClick={() => void deliver()}>
              <T>Send now</T>
            </Button>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
