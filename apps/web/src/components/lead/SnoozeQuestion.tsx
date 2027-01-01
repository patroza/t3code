/** Fork: puts a question away until later, and leads to the ones that are. */
import { useAtomValue } from "@effect/atom-react";
import {
  questionSnoozes,
  snoozedLabel,
  snoozedShownAtom,
} from "@t3tools/client-runtime/state/question-snooze";
import { snoozeRemainingLabel } from "@t3tools/client-runtime/state/thread-settled";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react";
import { AlarmClockIcon } from "lucide-react";
import { useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { usePrimarySettings } from "../../hooks/useSettings";
import { getFormattingLocale } from "../../i18n/runtime";
import { randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { leadThreads } from "../../state/leadThreads";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { formatShortTimestamp } from "../../timestampFormat";
import { requestCustomSnooze } from "../customSnoozeDialogStore";
import { Button } from "../ui/button";
import {
  Menu,
  MenuItem,
  MenuItemDetail,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { leadCommandSucceeded } from "./leadThreadMenu";

/** The card's one control for it, with short choices and those of snoozing a thread. */
export function SnoozeQuestionButton({
  thread,
  requestId,
}: {
  thread: ScopedThreadRef;
  requestId: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = thread;
  const canSnooze = useAtomValue(leadThreads.canSnoozeQuestionAtom(thread, requestId));
  const canTell = useAtomValue(leadThreads.canTellSnoozedQuestionAtom(thread, requestId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const presets = useAtomValue(serverEnvironment.settingsValueAtom(environmentId))?.snoozePresets;
  const [open, setOpen] = useState(false);
  const [tellOpen, setTellOpen] = useState(false);
  if (!canSnooze || !canOperate) return null;
  const locale = getFormattingLocale();
  const choices = open
    ? questionSnoozes(
        // oxlint-disable-next-line react/purity -- resolved only while the menu is open, so each opening reads a fresh time
        new Date(),
        {
          ...(presets ? { presets } : {}),
          formatTime: (date) => formatShortTimestamp(date.toISOString(), timestampFormat, locale),
          locale,
        },
        m,
      )
    : [];
  const snooze = async (snoozedUntil: string, tell: boolean) =>
    leadCommandSucceeded(
      await (tell ? leadThreads.snoozeQuestionAndTell : leadThreads.snoozeQuestion)(
        appAtomRegistry,
        thread,
        requestId,
        snoozedUntil,
        randomUUID,
      ),
      gt`Could not snooze the question`,
    );
  const renderChoices = (tell: boolean) => (
    <>
      {choices.map(({ id, title, subtitle, pick }) => (
        <MenuItem
          key={id}
          onClick={() => {
            const until = pick();
            if (until !== undefined) void snooze(until, tell);
            else {
              toastManager.add({
                type: "warning",
                title: gt`Could not snooze the question`,
                description: gt`That snooze time has passed. Choose another time.`,
              });
            }
          }}
        >
          {title}
          <MenuItemDetail>{subtitle}</MenuItemDetail>
        </MenuItem>
      ))}
      {choices.length > 0 ? <MenuSeparator /> : null}
      <MenuItem
        onClick={async () => {
          const choice = await requestCustomSnooze();
          if (choice) void snooze(choice.snoozedUntil, tell);
        }}
      >
        <T>Custom…</T>
      </MenuItem>
    </>
  );
  return (
    <Menu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setTellOpen(false);
      }}
    >
      <SharedTooltipTrigger
        label={<T>Snooze question</T>}
        render={
          <MenuTrigger
            render={<Button size="icon-xs" variant="ghost" aria-label={gt`Snooze question`} />}
          />
        }
      >
        <AlarmClockIcon className="size-3.5" />
      </SharedTooltipTrigger>
      <MenuPopup side="bottom" align="end">
        {renderChoices(false)}
        {canTell ? (
          <>
            <MenuSeparator />
            <MenuSub open={tellOpen} onOpenChange={setTellOpen}>
              <MenuSubTrigger
                data-testid="snooze-and-tell-trigger"
                onClick={(event) => {
                  // Clicking after hover must keep the submenu open rather than toggling it shut.
                  event.preventDefault();
                  setTellOpen(true);
                }}
              >
                <span className="flex flex-col text-left">
                  <span>
                    <T>Snooze and tell thread</T>
                  </span>
                  <span className="text-xs font-normal text-muted-foreground">
                    <T>Carries on with other work; not an answer</T>
                  </span>
                </span>
              </MenuSubTrigger>
              <MenuSubPopup data-testid="snooze-and-tell-menu">{renderChoices(true)}</MenuSubPopup>
            </MenuSub>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

/** Beside a snoozed question: how long it stays away, and the way to have it back now. */
export function SnoozedUntil({
  thread,
  requestId,
  until,
  told = false,
}: {
  thread: ScopedThreadRef;
  requestId: string;
  until: string;
  told?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const now = `${useNowMinute()}:00.000Z`;
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const wake = async () => {
    const result = await leadThreads.wakeQuestion(appAtomRegistry, thread, requestId, randomUUID);
    if (result !== null) leadCommandSucceeded(result, gt`Could not bring the question back`);
  };
  return (
    <span className="ms-auto flex shrink-0 items-center gap-1 ps-2">
      <span>
        {snoozeRemainingLabel(until, { now }, m) ?? gt({ context: "thread status" })`Snoozed`}
      </span>
      {told ? (
        <span data-testid="snoozed-thread-told" className="text-muted-foreground">
          · <T>Thread told</T>
        </span>
      ) : null}
      <Button size="xs" variant="ghost" disabled={!canOperate} onClick={() => void wake()}>
        <T>Wake now</T>
      </Button>
    </span>
  );
}

/** Above a composer: how many questions of the thread are put away, and the way to them. */
export function SnoozedQuestionsRow({
  threadRef,
  onOpen,
}: {
  threadRef: ScopedThreadRef;
  onOpen: () => void;
}) {
  const m = useMessages();
  const count = useAtomValue(leadThreads.snoozedCountOfAtom(threadRef));
  if (count === 0) return null;
  return (
    <div className="mb-1 flex">
      <Button
        size="xs"
        variant="ghost"
        data-testid="snoozed-questions"
        onClick={() => {
          appAtomRegistry.set(snoozedShownAtom, true);
          onOpen();
        }}
      >
        <AlarmClockIcon aria-hidden className="size-3.5 text-muted-foreground" />
        {m(snoozedLabel(count))}
      </Button>
    </div>
  );
}
