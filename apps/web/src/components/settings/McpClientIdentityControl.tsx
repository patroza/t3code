import type { AccessPlace } from "@t3tools/client-runtime/access-matrix";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { IdentityUsername } from "@t3tools/contracts/identity";
import { T, useGT } from "gt-react";
import { useState } from "react";

import type { AccessClientSession } from "@t3tools/client-runtime/environment-access";
import { identityEnvironment } from "~/state/identity";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

const MCP_CLIENT_SUBJECT = "mcp-client";
const EMPTY_INPUT = {} as const;

/** Who each MCP client session of one environment acts as, while that environment has an identity map. */
export function McpClientPlaceIdentity(props: { readonly place: AccessPlace }) {
  const { environment, sessions } = props.place;
  const mcpSessions = sessions.filter((session) => session.subject === MCP_CLIENT_SUBJECT);
  if (mcpSessions.length === 0) return null;
  return (
    <div className="flex flex-col gap-1 px-3 pb-3 sm:px-4">
      {mcpSessions.map((session) => (
        <McpClientIdentitySelect
          key={session.sessionId}
          environmentId={environment.environmentId}
          sessionId={session.sessionId}
          clientLabel={environment.label}
          canAssign={environment.canWrite}
        />
      ))}
    </div>
  );
}

function McpClientIdentitySelect(props: {
  readonly environmentId: EnvironmentId;
  readonly sessionId: AccessClientSession["sessionId"];
  readonly clientLabel: string;
  readonly canAssign: boolean;
}) {
  const gt = useGT();
  const { environmentId } = props;
  const target = { environmentId, input: EMPTY_INPUT };
  const snapshotQuery = useEnvironmentQuery(identityEnvironment.snapshot(target));
  const claimsQuery = useEnvironmentQuery(identityEnvironment.clientClaims(target));
  const setClaim = useAtomCommand(identityEnvironment.setClientClaim, {
    label: "identity-set-client-claim",
  });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const snapshot = snapshotQuery.data;
  if (snapshot == null || !snapshot.enabled) return null;

  const people = snapshot.people.toSorted((left, right) =>
    (left.name ?? left.username).localeCompare(right.name ?? right.username),
  );
  const claimed =
    claimsQuery.data?.claims.find((claim) => claim.sessionId === props.sessionId)?.username ?? "";

  return (
    <label className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
      <span className="shrink-0">
        <T>Identity</T>
      </span>
      <select
        aria-label={gt`Identity for ${{ client: props.clientLabel }}`}
        className="h-7 max-w-44 min-w-0 rounded-md border border-border/70 bg-background px-2 text-xs text-foreground disabled:opacity-60"
        data-testid="mcp-client-identity"
        disabled={!props.canAssign || pending}
        value={claimed}
        onChange={(event) => {
          const username = event.currentTarget.value;
          setPending(true);
          setError(null);
          void setClaim({
            environmentId,
            input: {
              sessionId: props.sessionId,
              username: username.length === 0 ? null : IdentityUsername.make(username),
            },
          }).then(
            (result) => {
              setPending(false);
              if (result._tag === "Failure") {
                setError(gt`Could not save identity.`);
                return;
              }
              claimsQuery.refresh();
            },
            () => {
              setPending(false);
              setError(gt`Could not save identity.`);
            },
          );
        }}
      >
        <option value="">{gt`Unassigned`}</option>
        {claimed.length > 0 && !people.some((person) => person.username === claimed) ? (
          <option value={claimed}>{claimed}</option>
        ) : null}
        {people.map((person) => (
          <option key={person.personId} value={person.username}>
            {person.name ?? person.username}
          </option>
        ))}
      </select>
      {error ? <span className="text-destructive">{error}</span> : null}
    </label>
  );
}
