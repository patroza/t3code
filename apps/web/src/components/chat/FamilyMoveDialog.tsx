/** Fork: "Continue on another machine" for a thread with threads under it. */
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  type FamilyMoveProject,
  type FamilyMoveRow,
  type FamilyMoveSession,
  type FamilyMoveView,
  familyText,
} from "@t3tools/client-runtime/state/family-move";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { FamilyMoveChoice } from "@t3tools/contracts/familyMoveRpc";
import { msg, useMessages } from "gt-react";
import { ArrowRightIcon, CircleCheckIcon, Clock3Icon, TriangleAlertIcon } from "lucide-react";
import { use, useEffect, useState } from "react";

import { cn } from "~/lib/utils";
import { useEnvironmentMachines } from "~/state/environments";
import { familyMoves } from "~/state/familyMove";
import { familyMovesOnScreen } from "~/state/familyMovesOnScreenFork";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { useHandoffProject } from "./useHandoffProject";

type Choose = Extract<FamilyMoveView, { kind: "choose" }>;
type Progress = Extract<FamilyMoveView, { kind: "progress" }>;

export function FamilyMoveDialog({
  threadRef,
  suggested,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly suggested?: Parameters<typeof familyMoves.open>[1];
  readonly onClose: () => void;
}) {
  const [session] = useState(() => familyMoves.open(threadRef, suggested));
  const isMoving = useAtomValue(session.viewAtom, ({ kind }) => kind === "progress");
  const key = scopedThreadKey(threadRef);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the route listener outside React reads it
  useEffect(() => {
    if (!isMoving) return;
    familyMovesOnScreen.add(key);
    return () => void familyMovesOnScreen.delete(key);
  }, [isMoving, key]);
  return <FamilyMoveWindow session={session} onClose={onClose} />;
}

/** One open dialog, whatever moves the threads behind it. */
export function FamilyMoveWindow({
  session,
  onClose,
}: {
  readonly session: FamilyMoveSession;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const registry = use(RegistryContext);
  const view = useAtomValue(session.viewAtom);
  const { kind } = view;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notes that it is on screen, and what the user saw first
  useEffect(() => {
    session.remember(registry, kind);
  }, [kind, registry, session]);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-xl" data-testid="family-move-dialog">
        <DialogHeader>
          <DialogTitle>
            {view.kind === "progress"
              ? familyText(view.title, m)
              : m(msg("Continue on another machine"))}
          </DialogTitle>
          {view.kind === "progress" ? null : (
            <DialogDescription>
              {m(
                msg(
                  "Threads move with their conversation and their code, including uncommitted changes. The copies left behind become read-only.",
                ),
              )}
            </DialogDescription>
          )}
        </DialogHeader>
        {view.kind === "loading" ? (
          <DialogPanel>
            <p className="flex items-center gap-2 text-muted-foreground text-sm">
              <Spinner size="sm" />
              {m(msg("Asking linked machines…"))}
            </p>
          </DialogPanel>
        ) : view.kind === "choose" ? (
          <ChooseThreads view={view} session={session} onClose={onClose} />
        ) : (
          <MoveProgress view={view} session={session} onClose={onClose} />
        )}
      </DialogPopup>
    </Dialog>
  );
}

function ChooseThreads({
  view,
  session,
  onClose,
}: {
  readonly view: Choose;
  readonly session: FamilyMoveSession;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const registry = use(RegistryContext);
  const machines = useEnvironmentMachines();
  const { destination } = view;
  return (
    <>
      <DialogPanel>
        <div className="space-y-4">
          <div className="flex items-center gap-3 text-sm">
            <span className="shrink-0 font-medium" id="family-move-to">
              {m(msg("Move to"))}
            </span>
            <Select
              value={destination?.environmentId ?? null}
              onValueChange={(value) => {
                if (value) session.setDestination(registry, value as EnvironmentId);
              }}
            >
              <SelectTrigger size="sm" className="min-w-0 flex-1" aria-labelledby="family-move-to">
                <SelectValue>
                  {destination === null ? (
                    m(
                      view.destinations.length === 0
                        ? msg("No linked machine")
                        : msg("Choose a machine"),
                    )
                  ) : (
                    <span className="flex min-w-0 items-center gap-2">
                      <EnvironmentMachineIcon
                        kind={machines.get(destination.environmentId) ?? "server"}
                        className="size-3.5 shrink-0"
                      />
                      <span className="truncate">{destination.label}</span>
                    </span>
                  )}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                {view.destinations.map(({ environmentId, label }) => (
                  <SelectItem key={environmentId} value={environmentId}>
                    {label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          <RadioGroup
            aria-label={m(msg("What moves"))}
            value={view.choices.find(({ selected }) => selected)?.id ?? ""}
            onValueChange={(value) => session.setChoice(registry, value as FamilyMoveChoice)}
          >
            {view.choices.map(({ id, label, count, selected }) => (
              <label key={id} className="flex items-center gap-2.5 text-sm">
                <Radio value={id} />
                <span className={cn("min-w-0 flex-1", selected && "font-medium")}>
                  {familyText(label, m)}
                </span>
                {count === null ? null : (
                  <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
                    {familyText(count, m)}
                  </span>
                )}
              </label>
            ))}
          </RadioGroup>
          {view.changed === null ? null : (
            <p role="status" className="rounded-lg border bg-muted/40 px-3 py-2 text-sm">
              {familyText(view.changed, m)}
            </p>
          )}
          {view.projects.map((project) => (
            <ProjectChoice
              key={`${project.key}:${destination?.environmentId}`}
              project={project}
              destination={destination?.environmentId}
              session={session}
            />
          ))}
          {view.rows.length === 0 ? null : (
            <FamilyTree rows={view.rows} onToggle={(key) => session.toggle(registry, key)} />
          )}
          {view.notes.length === 0 ? null : (
            <div className="space-y-1.5 text-muted-foreground text-xs">
              {view.notes.map((note) => {
                const text = familyText(note, m);
                return <p key={text}>{text}</p>;
              })}
            </div>
          )}
          <ErrorText error={view.error} />
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" size="sm" onClick={onClose}>
          {m(msg("Cancel"))}
        </Button>
        <Button
          size="sm"
          disabled={!view.action.enabled}
          onClick={() => void session.start(registry)}
        >
          {view.starting ? <Spinner size="sm" /> : null}
          {familyText(view.action.label, m)}
        </Button>
      </DialogFooter>
    </>
  );
}

/** Threads of a project whose repository has no single match there. */
function ProjectChoice({
  project,
  destination,
  session,
}: {
  readonly project: FamilyMoveProject;
  readonly destination: EnvironmentId | undefined;
  readonly session: FamilyMoveSession;
}) {
  const m = useMessages();
  const registry = use(RegistryContext);
  const { projectId, clone, picker } = useHandoffProject(
    project.threadRef,
    destination,
    true,
    false,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the picker is shared with the dialog for one thread and keeps its own choice
  useEffect(() => {
    if (projectId !== undefined && projectId !== project.projectId)
      session.setProject(registry, project.key, projectId);
  }, [projectId, project.projectId, project.key, registry, session]);
  return (
    <div className="space-y-2 text-sm">
      <p>{m(msg`Project for the threads on ${{ machine: project.machine }}`)}</p>
      {picker}
      {clone === undefined ? null : (
        <Button
          size="sm"
          variant="outline"
          onClick={() => clone((added) => session.setProject(registry, project.key, added))}
        >
          {m(msg("Add project there"))}
        </Button>
      )}
    </div>
  );
}

function MoveProgress({
  view,
  session,
  onClose,
}: {
  readonly view: Progress;
  readonly session: FamilyMoveSession;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const registry = use(RegistryContext);
  const { confirm } = view;
  if (confirm !== null)
    return (
      <>
        <DialogPanel>
          <div role="alert" className="space-y-1.5 text-sm">
            <p className="font-medium">{familyText(confirm.title, m)}</p>
            <p className="text-muted-foreground">{familyText(confirm.text, m)}</p>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button
            autoFocus
            variant="outline"
            size="sm"
            onClick={() => session.askCut(registry, false)}
          >
            {familyText(confirm.keep, m)}
          </Button>
          <Button variant="destructive" size="sm" onClick={() => void session.cut(registry)}>
            {familyText(confirm.cut, m)}
          </Button>
        </DialogFooter>
      </>
    );
  return (
    <>
      <DialogPanel>
        <div className="space-y-4">
          {view.alert === null ? null : (
            <div
              role="status"
              className="flex gap-2.5 rounded-lg border border-warning/32 bg-warning-surface p-3 text-sm"
            >
              <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-warning" />
              <div>
                <p className="font-medium">{familyText(view.alert.title, m)}</p>
                <p className="mt-0.5 text-muted-foreground">{familyText(view.alert.text, m)}</p>
              </div>
            </div>
          )}
          <div>
            <p className="font-medium text-sm" role="status">
              {familyText(view.count, m)}
            </p>
            <div
              role="progressbar"
              aria-label={familyText(view.count, m)}
              aria-valuemin={0}
              aria-valuemax={view.total}
              aria-valuenow={view.moved}
              className="mt-2 h-1.5 overflow-hidden rounded-full bg-foreground/10"
            >
              <div
                className="h-full rounded-full bg-primary"
                style={{ width: `${view.total === 0 ? 0 : (view.moved / view.total) * 100}%` }}
              />
            </div>
          </div>
          {view.sentence === null ? null : (
            <p className="text-sm">{familyText(view.sentence, m)}</p>
          )}
          <FamilyTree
            rows={view.rows}
            onRetry={(key) => void session.retry(registry, key)}
            showsMarks
          />
          {view.footnote === null ? null : (
            <p className="text-muted-foreground text-xs">{familyText(view.footnote, m)}</p>
          )}
          <ErrorText error={view.error} />
        </div>
      </DialogPanel>
      <DialogFooter>
        {view.start === null ? null : (
          <Button variant="outline" size="sm" onClick={() => void session.startRest(registry)}>
            {familyText(view.start, m)}
          </Button>
        )}
        {view.cut === null ? null : (
          <Button variant="outline" size="sm" onClick={() => session.askCut(registry, true)}>
            {familyText(view.cut, m)}
          </Button>
        )}
        {view.stop === null ? null : (
          <Button variant="outline" size="sm" onClick={() => void session.stop(registry)}>
            {familyText(view.stop, m)}
          </Button>
        )}
        {view.again === null ? null : (
          <Button variant="outline" size="sm" onClick={() => session.chooseAgain(registry)}>
            {familyText(view.again, m)}
          </Button>
        )}
        <Button size="sm" onClick={onClose}>
          {m(msg("Close"))}
        </Button>
      </DialogFooter>
    </>
  );
}

const ErrorText = ({ error }: { readonly error: Choose["error"] }) => {
  const m = useMessages();
  return error === null ? null : (
    <p role="alert" className="text-destructive text-sm">
      {familyText(error, m)}
    </p>
  );
};

const TONES: Record<FamilyMoveRow["tone"], string> = {
  plain: "text-foreground",
  muted: "text-muted-foreground",
  done: "text-foreground",
  active: "text-foreground",
  warning: "text-warning-foreground",
  error: "text-destructive",
};

function FamilyTree({
  rows,
  onToggle,
  onRetry,
  showsMarks = false,
}: {
  readonly rows: ReadonlyArray<FamilyMoveRow>;
  readonly onToggle?: (key: string) => void;
  readonly onRetry?: (key: string) => void;
  readonly showsMarks?: boolean;
}) {
  const m = useMessages();
  return (
    <ul
      aria-label={m(msg("What moves where"))}
      className="rounded-lg border bg-muted/40 px-3 py-1.5"
    >
      {rows.map((row) => (
        <li
          key={row.key}
          aria-label={familyText(row.label, m)}
          // A few hundred rows stay quick, as the browser skips those out of sight.
          className="flex min-w-0 items-stretch [contain-intrinsic-size:auto_2rem] [content-visibility:auto]"
        >
          {Array.from({ length: Math.min(row.depth, 6) }, (_, level) => (
            <span key={level} className="ms-2 w-3.5 shrink-0 self-stretch border-border border-s" />
          ))}
          <div className="flex min-w-0 flex-1 items-start gap-2.5 py-1.5">
            {row.check !== null ? (
              <span className="flex h-5 items-center">
                <Checkbox
                  aria-label={familyText(row.label, m)}
                  checked={row.check.checked}
                  disabled={row.check.disabled}
                  onCheckedChange={() => onToggle?.(row.key)}
                />
              </span>
            ) : showsMarks ? (
              <span className="flex h-5 items-center">
                <Mark row={row} />
              </span>
            ) : null}
            <div className="min-w-0 flex-1 sm:flex sm:flex-wrap sm:items-center sm:gap-x-3">
              <div className="flex min-w-0 items-center gap-1.5 text-sm leading-5 sm:flex-1">
                <span
                  className={cn(
                    "truncate",
                    row.tone === "muted" ? "text-muted-foreground" : "font-medium",
                  )}
                >
                  {familyText(row.title, m)}
                </span>
                {row.isLead ? (
                  <span className="inline-flex h-4 shrink-0 items-center rounded-sm border border-border bg-secondary px-1 font-medium text-2xs text-muted-foreground">
                    {m(msg("Lead"))}
                  </span>
                ) : null}
              </div>
              <div className={cn("text-xs leading-4 sm:leading-5", TONES[row.tone])}>
                <Where row={row} />
              </div>
              {row.lines.length === 0 && !row.canRetry ? null : (
                <div className="basis-full text-muted-foreground text-xs leading-4">
                  {row.lines.map((line) => {
                    const text = familyText(line, m);
                    return <div key={text}>{text}</div>;
                  })}
                  {row.canRetry && onRetry !== undefined ? (
                    <Button
                      size="xs"
                      variant="outline"
                      className="mt-1"
                      aria-label={m(msg`Try ${{ title: familyText(row.title, m) }} again`)}
                      onClick={() => onRetry(row.key)}
                    >
                      {m(msg("Try again"))}
                    </Button>
                  ) : null}
                </div>
              )}
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

function Where({ row }: { readonly row: FamilyMoveRow }) {
  const m = useMessages();
  const machines = useEnvironmentMachines();
  const icon = (
    <EnvironmentMachineIcon
      kind={machines.get(row.environmentId) ?? "server"}
      className="size-3 shrink-0"
    />
  );
  if (row.status !== null) return familyText(row.status, m);
  if (row.to === null)
    return (
      <span className="inline-flex items-center gap-1">
        {icon}
        {m(msg`Stays on ${{ machine: row.machine }}`)}
      </span>
    );
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <span className="inline-flex items-center gap-1 text-muted-foreground">
        {icon}
        {row.machine}
      </span>
      <ArrowRightIcon aria-hidden className="size-3 shrink-0 text-primary rtl:rotate-180" />
      <span className="font-medium">{row.to}</span>
    </span>
  );
}

function Mark({ row }: { readonly row: FamilyMoveRow }) {
  const machines = useEnvironmentMachines();
  switch (row.tone) {
    case "done":
      return <CircleCheckIcon aria-hidden className="size-4 text-success" />;
    case "active":
      return <Clock3Icon aria-hidden className="size-4 text-info" />;
    case "warning":
      return <Clock3Icon aria-hidden className="size-4 text-warning" />;
    case "error":
      return <TriangleAlertIcon aria-hidden className="size-4 text-destructive" />;
    default:
      // One that waits is still where it was. One that stays says so on its own line.
      return row.status === null ? (
        <span className="size-4" />
      ) : (
        <EnvironmentMachineIcon
          kind={machines.get(row.environmentId) ?? "server"}
          className="size-4 text-muted-foreground"
        />
      );
  }
}
