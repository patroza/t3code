import { useGT as useCopyTranslation } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import {
  claimPersonIdForEnvironment,
  isClaimedNonStarterParticipant,
} from "@t3tools/client-runtime/state/identity";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadParticipantSummary } from "@t3tools/contracts/identity";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { identityClaimPersonIdByEnvironmentAtom } from "../../state/identity";
import { IdentityAvatar } from "./IdentityAvatar";

/**
 * Creator micro-avatar + +N for thread list rows (mirrors web ParticipantStack).
 * Long-press / accessibility label carries the expanded roster; dense RN lists
 * skip hover popovers.
 */
export function ParticipantStack(props: {
  readonly environmentId: string;
  readonly participants: ReadonlyArray<ThreadParticipantSummary>;
  readonly channel?: string | null | undefined;
  readonly className?: string | undefined;
}) {
  const translateCopy = useCopyTranslation();

  const people = props.participants;
  const claimPersonIdByEnvironment = useAtomValue(identityClaimPersonIdByEnvironmentAtom);
  const claimPersonId = claimPersonIdForEnvironment(
    claimPersonIdByEnvironment,
    props.environmentId,
  );
  const youParticipated = isClaimedNonStarterParticipant({
    claimPersonId,
    participants: people,
  });
  if (people.length === 0) return null;

  const lead = people[0]!;
  const extras = people.slice(1);
  const label =
    extras.length === 0
      ? `Started by ${lead.username}`
      : `Started by ${lead.username}, ${extras.length} other participant${extras.length === 1 ? "" : "s"}`;
  const accessibleLabel = youParticipated ? `${label}. You participated` : label;

  return (
    <View
      accessibilityLabel={accessibleLabel}
      accessibilityRole="text"
      className={cn("flex-row items-center gap-0.5 shrink-0", props.className)}
      testID="participant-stack"
    >
      <View className="relative shrink-0 pr-0.5">
        <IdentityAvatar
          personId={lead.personId}
          username={lead.username}
          name={lead.name}
          size="micro"
          highlighted={lead.personId === claimPersonId}
        />
        <SourceChannelGlyph channel={props.channel ?? lead.firstChannel} overlay />
      </View>
      {extras.length > 0 ? (
        <View
          accessibilityElementsHidden={!youParticipated}
          importantForAccessibility={youParticipated ? "auto" : "no-hide-descendants"}
          accessibilityLabel={youParticipated ? translateCopy`You participated` : undefined}
          className={cn(
            "size-3.5 items-center justify-center rounded-full",
            youParticipated ? "border border-primary bg-primary/15" : "bg-subtle",
          )}
          testID={youParticipated ? "you-participated-indicator" : undefined}
        >
          <Text
            className={cn(
              "text-[8px] font-t3-medium",
              youParticipated ? "text-primary" : "text-foreground-tertiary",
            )}
          >
            +{extras.length}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

export function SourceChannelGlyph(props: {
  readonly channel: string | null | undefined;
  readonly overlay?: boolean;
  readonly className?: string | undefined;
}) {
  const translateCopy = useCopyTranslation();

  if (!props.channel) return null;
  const short =
    props.channel === "desktop"
      ? "D"
      : props.channel === "web"
        ? "W"
        : props.channel === "mobile"
          ? "M"
          : props.channel === "discord"
            ? "Δ"
            : props.channel === "jira"
              ? "J"
              : props.channel === "github"
                ? "G"
                : props.channel.slice(0, 1).toUpperCase();
  return (
    <View
      accessibilityLabel={translateCopy`Source ${{ value0: props.channel }}`}
      accessibilityRole="text"
      className={cn(
        props.overlay
          ? "absolute -bottom-0.5 -right-0.5 size-2.5 items-center justify-center rounded-full border border-border bg-background"
          : "size-3.5 shrink-0 items-center justify-center rounded border border-border opacity-70",
        props.className,
      )}
      testID="source-channel-glyph"
    >
      <Text
        className={cn(
          "font-t3-bold text-foreground-tertiary",
          props.overlay ? "text-[6px]" : "text-[8px]",
        )}
      >
        {short}
      </Text>
    </View>
  );
}

/** Optional trailing metadata that never changes a thread title's alignment. */
export function ThreadIdentityMark(props: {
  readonly environmentId: string;
  readonly originChannel?: string | null | undefined;
  readonly participants?: ReadonlyArray<ThreadParticipantSummary> | null | undefined;
  readonly className?: string | undefined;
}) {
  const participants = props.participants ?? [];
  const channel = props.originChannel ?? participants[0]?.firstChannel ?? null;
  if (!hasIdentityMark(props.originChannel, participants)) return null;
  if (participants.length === 0) {
    return <SourceChannelGlyph channel={channel} className={props.className} />;
  }
  return (
    <ParticipantStack
      environmentId={props.environmentId}
      participants={participants}
      channel={channel}
      className={props.className}
    />
  );
}

function hasIdentityMark(
  originChannel: string | null | undefined,
  participants: ReadonlyArray<ThreadParticipantSummary>,
): boolean {
  return Boolean(originChannel ?? participants[0]?.firstChannel) || participants.length > 0;
}

/** Whether ThreadShellIdentityMark renders anything for this thread shell. */
export function threadShellHasIdentityMark(
  thread: Pick<EnvironmentThreadShell, "source">,
): boolean {
  return hasIdentityMark(
    thread.source.originSource?.channel,
    thread.source.participantSummaries ?? [],
  );
}

/** Thread list hook: the identity mark for one thread shell. */
export function ThreadShellIdentityMark(props: {
  readonly thread: Pick<EnvironmentThreadShell, "environmentId" | "source">;
  readonly className?: string | undefined;
}) {
  return (
    <ThreadIdentityMark
      environmentId={props.thread.environmentId}
      originChannel={props.thread.source.originSource?.channel}
      participants={props.thread.source.participantSummaries}
      className={props.className}
    />
  );
}
