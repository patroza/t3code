/**
 * Fork: takes people's comments and reviews on a pull request to the one thread that works on it.
 * The rules are in pullRequestCommentRulesFork.ts. PullRequestWatchReactor calls it from its own
 * passes, so nothing here polls, and pull requests are only read when GitHub says they changed.
 */
import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import type { PullRequestComment, PullRequestRef } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { isLeadThread } from "@t3tools/shared/leadThreads";
import * as GitHubAppInstallationAuth from "@t3tools/source-control-github/server/appInstallationAuth";
import type {
  CheckedRemark,
  ProviderRemark,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { ServerConfig } from "../config.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import {
  legacyThreadPullRequestKey,
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  commentRules,
  type CommentRules,
  isImpostor,
  isSwitchedOn,
  isTaken,
  needsPermission,
  receiverOf,
  remarkMessage,
  standingOf,
  staysWithWatch,
} from "./pullRequestCommentRulesFork.ts";

/** A remark nobody took for this long is history. */
const LOOK_BACK_MS = 7 * 24 * 60 * 60_000;
const RETRY_MS = 10 * 60_000;
/** An App without the right to react never gets it by asking again. */
const REACTION_TRIES = 5;
const SEND_TRIES = 20;

type Source = Pick<PullRequestService.PullRequestService["Service"], "readRemarks" | "setReaction">;

export class PullRequestCommentsFork extends Context.Service<
  PullRequestCommentsFork,
  {
    /** Delivers what is new and returns what the watch still reports itself. */
    readonly sift: (
      reference: PullRequestRef,
      link: ThreadPullRequestLink,
      comments: ReadonlyArray<PullRequestComment>,
    ) => Effect.Effect<ReadonlyArray<PullRequestComment>>;
    /** Pull requests no thread watches any more, and remarks that wait for a 👀. */
    readonly sweep: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/PullRequestCommentsFork") {}

const textOf = (remark: ProviderRemark) =>
  JSON.stringify([remark.body, remark.lines.map((line) => line.body), remark.editedByOther]);

/** `since` is when the feature was first on: older remarks reached their threads the old way. */
export const make = Effect.fn("PullRequestCommentsFork.make")(function* (
  source: Source,
  rules: CommentRules,
  since: number,
) {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  // All of it can be lost: GitHub's 👀 and the command receipts say what was delivered.
  const done = new Set<string>();
  const ignored = new Map<string, string>();
  const asToday = new Set<string>();
  const impostors = new Set<string>();
  const reactionTries = new Map<string, number>();
  const noticed = new Set<string>();
  const seenAt = new Map<string, string | null>();
  const due = new Map<string, number>();

  const orRetry = <E, R>(link: ThreadPullRequestLink, effect: Effect.Effect<boolean, E, R>) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.gen(function* () {
              const key = threadPullRequestKeyOf(link);
              const retryAt = (yield* Clock.currentTimeMillis) + RETRY_MS;
              due.set(key, Math.min(retryAt, due.get(key) ?? retryAt));
              yield* Effect.logWarning("pull request comments not delivered", {
                pullRequest: key,
                cause,
              });
              return false;
            }),
      ),
    );

  const candidatesFor = Effect.fnUntraced(function* (key: string) {
    const linked = yield* projections.getThreadsWithPullRequests();
    const onBranch = (yield* engine.getShellSnapshot()).threads.filter(
      ({ branchPullRequest }) =>
        branchPullRequest != null &&
        threadPullRequestKeyOf(legacyThreadPullRequestKey(branchPullRequest)) === key,
    );
    const shells = new Map(onBranch.map((thread) => [thread.id, thread]));
    for (const { id, pullRequests } of linked) {
      if (shells.has(id) || !(pullRequests ?? []).some((l) => threadPullRequestKeyOf(l) === key)) {
        continue;
      }
      const shell = yield* engine.getThreadShell(id);
      if (shell !== null) shells.set(id, shell);
    }
    return [...shells.values()].flatMap((thread) => {
      const links = (thread.pullRequests ?? []).filter((l) => threadPullRequestKeyOf(l) === key);
      const link = visibleThreadPullRequests(links)[0];
      if (
        thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        thread.lineage.sideChat === true ||
        thread.handoff?.state === "departing" ||
        thread.handoff?.state === "departed" ||
        isProviderNativeSubagentThread(thread) ||
        // The user took the pull request off this thread.
        (link === undefined && links.length > 0)
      ) {
        return [];
      }
      return [
        {
          threadId: thread.id,
          created: link?.source === "created",
          onBranch:
            shells.get(thread.id) !== undefined &&
            (onBranch.includes(thread) ||
              (thread.branch !== null && thread.branch === link?.snapshot?.headBranch)),
          lead: isLeadThread(thread),
          linkedAt: link?.linkedAt ?? DateTime.formatIso(thread.createdAt),
        },
      ];
    });
  });

  /**
   * The ids are stable, so a server that stopped before the 👀 sends nothing twice. A refused
   * command keeps its id for good, so the next try takes the next one.
   */
  const send = (
    remarkId: string,
    threadId: ThreadId,
    text: string,
    attempt = 0,
  ): Effect.Effect<void, Orchestrator.OrchestratorV2Error> => {
    const id = `pr-comment:${remarkId}${attempt === 0 ? "" : `:${attempt}`}`;
    return engine
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:${id}`),
        messageId: MessageId.make(`message:${id}`),
        threadId,
        text,
        attachments: [],
        // Joins a running turn, which a notification could not.
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "auto",
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.asVoid,
        Effect.catchTags({
          // Another thread already has it.
          OrchestratorCommandIdConflictError: () => Effect.void,
          OrchestratorCommandPreviouslyRejectedError: (error) =>
            attempt < SEND_TRIES ? send(remarkId, threadId, text, attempt + 1) : Effect.fail(error),
        }),
      );
  };

  const deliver = Effect.fn("PullRequestCommentsFork.deliver")(function* (
    reference: PullRequestRef,
    link: ThreadPullRequestLink,
    remark: CheckedRemark,
    standing: "order" | "information",
  ) {
    const key = threadPullRequestKeyOf(link);
    const receiver = receiverOf(yield* candidatesFor(key), remark.at);
    if (receiver === null) return;
    const readyAt = Date.parse(remark.at) + receiver.waitMs;
    if (readyAt > (yield* Clock.currentTimeMillis)) {
      due.set(key, Math.min(readyAt, due.get(key) ?? readyAt));
      return;
    }
    yield* send(remark.id, receiver.threadId, remarkMessage({ ...link, remark, standing }));
    const tries = (reactionTries.get(remark.id) ?? 0) + 1;
    const reacted = yield* source
      .setReaction({ ...reference, subjectId: remark.reactTo, content: "eyes", reacted: true })
      .pipe(
        Effect.as(true),
        Effect.catch((cause) =>
          Effect.logWarning("pull request comment delivered without its 👀", {
            pullRequest: key,
            tries,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
    if (reacted || tries >= REACTION_TRIES) {
      done.add(remark.id);
      reactionTries.delete(remark.id);
    } else {
      reactionTries.set(remark.id, tries);
      due.set(key, 0);
    }
  });

  const read = Effect.fn("PullRequestCommentsFork.read")(
    function* (reference: PullRequestRef, link: ThreadPullRequestLink) {
      if (source.readRemarks === undefined) return false;
      const oldest = Math.max(since, (yield* Clock.currentTimeMillis) - LOOK_BACK_MS);
      const isOpen = (remark: ProviderRemark) =>
        Date.parse(remark.at) >= oldest &&
        !done.has(remark.id) &&
        ignored.get(remark.id) !== textOf(remark);
      const remarks = yield* source.readRemarks(reference, (remark) => {
        const permission = isOpen(remark) && needsPermission(remark, rules);
        const seenBy =
          isOpen(remark) &&
          ["order", "information"].includes(
            standingOf({ ...remark, permission: permission ? "write" : null }, rules),
          );
        return { permission, seenBy };
      });
      due.delete(threadPullRequestKeyOf(link));
      for (const remark of remarks ?? []) {
        if (isImpostor(remark, rules)) {
          for (const { id } of [remark, ...remark.lines]) impostors.add(id);
        }
        if (!isOpen(remark)) continue;
        const standing = standingOf(remark, rules);
        if (standing === "as-today") asToday.add(remark.id);
        if (standing === "as-today" || standing === "nobody") {
          ignored.set(remark.id, textOf(remark));
        } else if (isTaken(remark, rules)) {
          done.add(remark.id);
        } else {
          yield* orRetry(link, Effect.as(deliver(reference, link, remark, standing), true));
        }
      }
      return true;
    },
    (effect, _reference, link) => orRetry(link, effect),
  );

  return PullRequestCommentsFork.of({
    sift: Effect.fn("PullRequestCommentsFork.sift")(function* (reference, link, comments) {
      const ids = comments.map((comment) => `${comment.id} ${comment.editedAt ?? ""}`);
      if (ids.some((id) => !noticed.has(id)) && (yield* read(reference, link))) {
        for (const id of ids) noticed.add(id);
      }
      return comments.filter((comment) => staysWithWatch(comment, rules, asToday, impostors));
    }),
    sweep: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const open = new Map<
        string,
        { reference: PullRequestRef; link: ThreadPullRequestLink; watched: boolean }
      >();
      for (const thread of yield* projections.getThreadsWithPullRequests()) {
        for (const link of visibleThreadPullRequests(thread.pullRequests ?? [])) {
          if (link.snapshot?.state !== "open") continue;
          const key = threadPullRequestKeyOf(link);
          const known = open.get(key);
          open.set(key, {
            reference: {
              projectId: thread.projectId,
              host: link.host,
              repository: link.repository,
              number: link.number,
            },
            link,
            watched: known?.watched === true || link.watch !== undefined,
          });
        }
      }
      for (const map of [seenAt, due]) {
        for (const key of map.keys()) if (!open.has(key)) map.delete(key);
      }
      for (const [key, { reference, link, watched }] of open) {
        const updatedAt = link.snapshot?.updatedAt ?? null;
        // A watched one is read when its watch sees a new remark. The sync that every open pull
        // request gets anyway says when one without a watch changed.
        const changed = !watched && seenAt.get(key) !== updatedAt;
        const waitsUntil = due.get(key);
        if (waitsUntil === undefined ? !changed : waitsUntil > now) continue;
        seenAt.set(key, updatedAt);
        yield* read(reference, link);
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("pull request comments sweep failed", { cause }),
      ),
      Effect.withSpan("PullRequestCommentsFork.sweep"),
    ),
  });
});

/** Forgotten while the feature is off: what was written then reached its threads the old way. */
const readSince = Effect.fn("PullRequestCommentsFork.readSince")(function* (on: boolean) {
  const files = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig;
  const filePath = path.join(stateDir, "pr-comments-since");
  if (!on) return yield* files.remove(filePath).pipe(Effect.ignore, Effect.as(0));
  const saved = yield* files.readFileString(filePath).pipe(
    Effect.map(Number),
    Effect.orElseSucceed(() => 0),
  );
  if (Number.isSafeInteger(saved) && saved > 0) return saved;
  const now = yield* Clock.currentTimeMillis;
  yield* writeFileStringAtomically({ filePath, contents: `${now}` }).pipe(
    Effect.catch((cause) => Effect.logWarning("pull request comments start not saved", { cause })),
  );
  return now;
});

/** Empty while the feature is off, and then the watch works as if this file did not exist. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* Effect.serviceOption(GitHubAppInstallationAuth.GitHubAppInstallationAuth);
    const config = Option.isSome(auth) ? auth.value.config : undefined;
    const apps =
      config?.mode === "apps-file"
        ? config.apps.flatMap(({ name, reviewer }) => [name, reviewer?.name])
        : [];
    const rules = commentRules(
      process.env,
      apps.filter((name) => name !== undefined),
    );
    const since = yield* readSince(rules !== null);
    if (rules === null) {
      if (isSwitchedOn(process.env)) {
        yield* Effect.logWarning(
          "pr_comments_to_thread is on but does nothing: T3CODE_PR_ORDERS_FROM names no GitHub account number",
        );
      }
      return Layer.empty;
    }
    yield* Effect.logInfo("pull request comments go to their threads", {
      bots: [...rules.bots],
    });
    return Layer.effect(
      PullRequestCommentsFork,
      Effect.flatMap(PullRequestService.PullRequestService, (source) => make(source, rules, since)),
    );
  }),
);
