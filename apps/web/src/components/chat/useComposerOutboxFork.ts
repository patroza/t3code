import {
  collectInlineContextIds,
  formatInlineContextReference,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { shouldRetryThreadOutboxDelivery } from "@t3tools/client-runtime/state/thread-outbox";
import { parseCodexFeedbackCommand } from "@t3tools/client-runtime/state/threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  type EnvironmentId,
  type MessageId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  threadContextsOutsideEnvironment,
} from "@t3tools/shared/composerContextReferences";
import { isClearComposerCommand, parseSideChatCommand } from "@t3tools/shared/composerTrigger";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, useMessages } from "gt-react";
import { useRef } from "react";

import { planAdvanceToNextThread } from "../../advanceToNextThread";
import type { ComposerSubmissionIntent } from "../../composer-logic";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  composerFileNeedsReattach,
  composerTargetKey,
  isFollowUpDraft,
  markFollowUpDraft,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { releaseDraftAttachments } from "../../lib/attachmentUploadQueue";
import { buildMessageContext, responseContextReference } from "../../lib/composerContextRecords";
import { newMessageId, randomUUID } from "../../lib/utils";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { readEnvironmentScopeDenied, useEnvironmentScopeDenied } from "../../state/session";
import {
  enqueueWebOutboxMessage,
  hasWebOutboxBacklog,
  isWebOutboxSynced,
  refuseWebOutboxMessage,
  removeWebOutboxMessage,
  type WebQueuedThreadMessageDraftInput,
} from "../../state/threadOutboxFork";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import {
  deriveComposerSendState,
  deriveComposerSendTitle,
  formatOutgoingPrompt,
  planComposerTurn,
  snapshotComposerSend,
} from "../ChatView.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ChatComposerHandle } from "./ChatComposer";
import { draftSendState, restoreComposerDraft } from "./chatViewSend";
import { disarmFreshSession, readFreshSessionArm } from "./freshSessionArms";
import { countPreparingComposerImages } from "./preparingComposerImages";
import type { ComposerSendInput } from "./useComposerSend";

type SendContext = ReturnType<ChatComposerHandle["getSendContext"]>;

interface TakeInput {
  readonly prompt: string;
  readonly sendCtx: SendContext | undefined;
  readonly dispatchMode: ComposerDispatchMode;
  readonly submissionIntent: ComposerSubmissionIntent;
  readonly directAnnotation: object | undefined;
}

interface TurnTarget {
  readonly environmentId: EnvironmentId;
  readonly input: StartThreadTurnInput;
}

/** Longer than a healthy server takes, so normal sends never touch the queue. */
const SLOW_ANSWER_MS = 1_500;

/** What the composer gets in place of the server's answer: the queue has the message now. */
const KEPT = { sequence: 0 };

/** What the steps before a turn could not tell the server; the queued turn repeats it. */
interface UnsentTurnSetup {
  readonly failure: AtomCommandResult<never, unknown>;
  readonly branch?: string | undefined;
  readonly compactCommandId?: CommandId;
  readonly compactMessageId?: MessageId;
}

/** Whether the server may still get this later: it never answered, or never heard of it. */
function connectionWasLost(
  environmentId: EnvironmentId,
  result: AtomCommandResult<unknown, unknown>,
) {
  if (result._tag !== "Failure") return false;
  if (isAtomCommandInterrupted(result)) return true;
  const error = squashAtomCommandFailure(result);
  return (
    shouldRetryThreadOutboxDelivery(error) ||
    // Without a session no scope is known, which reads as "not allowed" until the server answers.
    (typeof error === "object" &&
      error !== null &&
      "_tag" in error &&
      error._tag === "EnvironmentAuthorizationError" &&
      !readEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope))
  );
}

function outboxAttachment(
  attachment: ComposerImageAttachment | ComposerFileAttachment,
  id = attachment.id,
): WebQueuedThreadMessageDraftInput["attachments"][number] {
  return {
    id,
    type: attachment.type,
    name: attachment.name,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
    ...(attachment.file ? { blob: attachment.file } : {}),
    ...(attachment.type === "file" && !attachment.file && attachment.uploadedAttachmentId
      ? { uploadedAttachmentId: attachment.uploadedAttachmentId }
      : {}),
    ...(attachment.type === "image" && attachment.source ? { imageSource: attachment.source } : {}),
    ...(attachment.type === "file" && attachment.source ? { fileSource: attachment.source } : {}),
  };
}

/**
 * Keeps other windows from delivering what waits behind a send this window still has on its way.
 * Resolves once this window holds the thread, or at once where another one does.
 */
function holdThreadDuring(threadKey: string, sending: () => boolean): Promise<void> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) return Promise.resolve();
  return new Promise((resolve) => {
    void locks
      .request(`t3code:outbox:${threadKey}`, { ifAvailable: true }, (lock) => {
        resolve();
        if (!lock) return;
        return new Promise<void>((release) => {
          const timer = setInterval(() => {
            if (sending()) return;
            clearInterval(timer);
            release();
          }, 100);
        });
      })
      .catch(() => resolve());
  });
}

/**
 * Whether the outbox may take this composer's messages. While the server has not said what this
 * device may do, as after opening the app without it, that counts as yes: the server decides.
 */
export function useOutboxOpen(environmentId: EnvironmentId, existingThread: boolean): boolean {
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  return existingThread && !denied;
}

/**
 * Lets the composer of an existing thread always accept a message (fork only, until
 * pingdotgg/t3code#59089 or its successor does): `take` queues one that cannot go out now, and
 * `keepLostTurn` queues one whose connection was lost on the way, under the id it was sent with.
 */
export function useComposerOutbox(input: ComposerSendInput) {
  const m = useMessages();
  const linkedEnvironments = useLinkedEnvironments(input.environmentId);
  const unsentSetupRef = useRef(new Map<ThreadId, UnsentTurnSetup>());
  const { environmentId, routeThreadKey, activeThread, composerDraftTarget } = input;
  const { composerRef, promptRef } = input;

  const take = ({
    prompt,
    sendCtx,
    dispatchMode,
    submissionIntent,
    directAnnotation,
  }: TakeInput): boolean => {
    if (
      !input.isServerThread ||
      !activeThread ||
      !sendCtx?.providerAvailable ||
      sendCtx.multipleModelSelections !== null ||
      sendCtx.answeringPendingUserInput ||
      // Text sent beside an open approval answers it, which only the live thread can do.
      sendCtx.shownPendingApprovalIds.length > 0 ||
      directAnnotation !== undefined ||
      input.queuedRunEdit.isEditing ||
      input.workspaceMissing ||
      input.isRevertingCheckpoint ||
      parseSideChatCommand(prompt) !== null ||
      sendCtx.files.some(composerFileNeedsReattach) ||
      countPreparingComposerImages(composerTargetKey(composerDraftTarget)) > 0 ||
      readEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope)
    ) {
      return false;
    }
    const threadId = activeThread.id;
    const { sendInFlight } = draftSendState(routeThreadKey);
    const behindAnother =
      sendInFlight.current ||
      (input.isSendBusy && !input.sendQueuesBehindSetup) ||
      !isWebOutboxSynced() ||
      hasWebOutboxBacklog(environmentId, threadId);
    if (!input.activeEnvironmentUnavailable && !behindAnother) return false;

    const store = useComposerDraftStore.getState();
    const replyTo = store.getComposerDraft(composerDraftTarget)?.replyTo ?? null;
    const promptWithReply =
      replyTo && !collectInlineContextIds(prompt).includes(replyTo.contextId)
        ? `${formatInlineContextReference(responseContextReference(replyTo))} ${prompt}`
        : prompt;
    const { trimmedPrompt, sendableTerminalContexts, hasSendableContent } = deriveComposerSendState(
      {
        prompt: promptWithReply,
        imageCount: sendCtx.images.length + sendCtx.files.length,
        terminalContexts: sendCtx.terminalContexts,
        elementContextCount:
          sendCtx.previewAnnotations.length +
          sendCtx.reviewComments.length +
          sendCtx.threadContexts.length +
          sendCtx.environmentContexts.length,
      },
    );
    if (
      !hasSendableContent ||
      (input.freshSessionAvailable && isClearComposerCommand(trimmedPrompt)) ||
      (sendCtx.selectedProvider === "codex" && parseCodexFeedbackCommand(trimmedPrompt)) ||
      threadContextsOutsideEnvironment({
        text: promptWithReply,
        records: sendCtx.threadContexts,
        environmentId,
        linkedEnvironments,
      }).length > 0
    ) {
      return false;
    }
    const snapshot = snapshotComposerSend({
      ...sendCtx,
      prompt: promptWithReply,
      sendableTerminalContexts,
      replyTo,
    });
    // A message still on its way owns the armed fresh session and the compaction before it.
    const freshArm =
      input.freshSessionAvailable && !behindAnother
        ? readFreshSessionArm(routeThreadKey)
        : undefined;
    const plan = planComposerTurn({
      messageText: snapshot.messageText,
      sendQueuesBehindSetup: input.sendQueuesBehindSetup,
      isServerThread: true,
      activeMessageCount: input.activeMessageCount,
      sendEnvMode: input.sendEnvMode,
      worktreePath: activeThread.worktreePath,
      activeThreadBranch: input.activeThreadBranch,
      projectIsGitRepo: input.knownIsGitRepo,
      isScratchProject: input.activeProjectIsScratch,
      resumeCompactionTokens: behindAnother ? null : input.resumeCompactionTokens,
      keepFullHistory: input.keepFullHistory,
      phase: input.phase,
      dispatchMode,
      freshContext: freshArm !== undefined,
    });
    // Its first message still has to create the worktree, which needs the server now.
    if (plan.missingWorktreeBaseBranch || plan.baseBranchForWorktree !== null) return false;
    const text = formatOutgoingPrompt({
      provider: sendCtx.selectedProvider,
      model: sendCtx.selectedModel,
      models: sendCtx.selectedProviderModels,
      effort: sendCtx.selectedPromptEffort,
      text: snapshot.messageText || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
    });
    const composer = composerRef.current;
    const composerShowsDraft =
      composer?.getAttachmentTargetKey() === composerTargetKey(composerDraftTarget);
    if (composerShowsDraft && composer?.validateProviderInput(text) === false) return true;
    const context = buildMessageContext({
      ...snapshot,
      attachments: snapshot.attachments.map((attachment) => ({
        attachment,
        attachmentId: attachment.id,
      })),
    });
    const threadKey = scopedThreadKey(scopeThreadRef(environmentId, threadId));
    const message: WebQueuedThreadMessageDraftInput = {
      environmentId,
      threadId,
      messageId: newMessageId(),
      text,
      draftText: snapshot.draftText,
      ...(context ? { context } : {}),
      attachments: snapshot.attachments.map((attachment) => outboxAttachment(attachment)),
      modelSelection: sendCtx.selectedModelSelection,
      runtimeMode: input.runtimeMode,
      interactionMode: DEFAULT_INTERACTION_MODE,
      dispatchMode: plan.turnDispatchMode,
      compactBeforeSend: plan.compactBeforeSend,
      freshContext: freshArm !== undefined,
      titleSeed: deriveComposerSendTitle(snapshot, m),
      ...(input.localCheckoutBranchMismatch
        ? { syncBranch: input.localCheckoutBranchMismatch.currentBranch }
        : {}),
      createdAt: new Date().toISOString(),
    };
    const saved = (
      sendInFlight.current
        ? holdThreadDuring(threadKey, () => sendInFlight.current)
        : Promise.resolve()
    ).then(() => enqueueWebOutboxMessage(message));

    // Cleared before the save ends, so a second Enter finds an empty composer. The draft stays on
    // disk until then, and comes back if the save fails.
    const wasFollowUpDraft = isFollowUpDraft(composerDraftTarget);
    store.clearComposerContent(composerDraftTarget, { keepSavedUntil: saved });
    if (composerShowsDraft) {
      promptRef.current = "";
      composer?.resetCursorState({ prompt: "" });
    }
    input.setThreadError(threadId, null);
    void saved.then(
      () => {
        if (freshArm !== undefined) disarmFreshSession(routeThreadKey, freshArm);
        if (input.keepFullHistory && !behindAnother) {
          input.setKeepFullHistory(routeThreadKey, false);
        }
        // The queue has the bytes and uploads them itself; a file without any keeps its upload.
        releaseDraftAttachments(snapshot.attachments.filter((attachment) => attachment.file));
        for (const image of snapshot.images) {
          if (image.previewUrl.startsWith("blob:")) URL.revokeObjectURL(image.previewUrl);
        }
      },
      (error: unknown) => {
        restoreComposerDraft(composerDraftTarget, snapshot);
        if (wasFollowUpDraft) markFollowUpDraft(composerDraftTarget);
        const restored = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
        const current = composerRef.current;
        if (current?.getAttachmentTargetKey() === composerTargetKey(composerDraftTarget)) {
          promptRef.current = restored?.prompt ?? snapshot.draftText;
          current?.resetCursorState({ prompt: promptRef.current });
        }
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("This device could not keep the message")),
            description: m(
              msg(
                "It is back in the composer. Free some storage, or send it once you are connected.",
              ),
            ),
            data: { hideCopyButton: true },
          }),
        );
        console.error("[thread-outbox] could not store a message", error);
      },
    );
    if (submissionIntent === "next") {
      void (
        planAdvanceToNextThread(scopeThreadRef(environmentId, threadId)) ??
        input.handleNewThreadInActiveProject
      )();
    } else if (submissionIntent === "background") {
      input.handleNewThreadInActiveProject();
    }
    return true;
  };

  const persistThreadSettingsForNextTurn: ComposerSendInput["persistThreadSettingsForNextTurn"] =
    async (settings) => {
      unsentSetupRef.current.delete(settings.threadId);
      const result = await input.persistThreadSettingsForNextTurn(settings);
      if (!connectionWasLost(environmentId, result)) return result;
      unsentSetupRef.current.set(settings.threadId, {
        failure: result as AtomCommandResult<never, unknown>,
        branch: settings.branch,
      });
      return AsyncResult.success(undefined);
    };

  const storeLostTurn = async (
    turn: StartThreadTurnInput & { readonly commandId: CommandId },
    setup: UnsentTurnSetup | undefined,
    refusedReason: string | undefined,
  ): Promise<boolean> => {
    const threadKey = scopedThreadKey(scopeThreadRef(environmentId, turn.threadId));
    // Upstream keeps the draft of a send that has not left; it still has the attachments' bytes.
    const draft = sendingDrafts.get(turn.message.messageId);
    const drafts = draft ? [...draft.images, ...draft.files] : [];
    const { attachments } = turn.message;
    if (
      !turn.modelSelection ||
      drafts.length !== attachments.length ||
      drafts.some((entry, index) => !entry.file || entry.name !== attachments[index]!.name)
    ) {
      return false;
    }
    try {
      await enqueueWebOutboxMessage({
        environmentId,
        threadId: turn.threadId,
        messageId: turn.message.messageId,
        commandId: turn.commandId,
        text: turn.message.text,
        draftText: draft?.prompt ?? turn.message.text,
        ...(turn.message.context ? { context: turn.message.context } : {}),
        attachments: drafts.map((entry, index) => {
          const sent = attachments[index]!;
          return outboxAttachment(entry, "id" in sent && sent.id ? sent.id : entry.id);
        }),
        modelSelection: turn.modelSelection,
        runtimeMode: turn.runtimeMode,
        interactionMode: turn.interactionMode,
        ...(turn.dispatchMode && turn.dispatchMode !== "start"
          ? { dispatchMode: turn.dispatchMode }
          : {}),
        ...(turn.freshContext ? { freshContext: true } : {}),
        ...(setup?.compactCommandId
          ? {
              compactBeforeSend: true,
              compactCommandId: setup.compactCommandId,
              ...(setup.compactMessageId ? { compactMessageId: setup.compactMessageId } : {}),
            }
          : {}),
        ...(setup?.branch ? { syncBranch: setup.branch } : {}),
        titleSeed: turn.titleSeed ?? turn.message.text,
        createdAt: new Date().toISOString(),
        beforeBacklog: true,
        ...(refusedReason === undefined
          ? { dispatchAttempted: setup === undefined }
          : { refusedReason }),
      });
    } catch {
      return false;
    }
    input.setOptimisticUserMessages((messages) =>
      messages.filter((message) => message.id !== turn.message.messageId),
    );
    if (input.currentRouteThreadKeyRef.current === threadKey) input.resetLocalDispatch();
    return true;
  };

  const keepLostTurn =
    <A, E>(send: (value: TurnTarget) => Promise<AtomCommandResult<A, E>>) =>
    async (value: TurnTarget): Promise<AtomCommandResult<A | typeof KEPT, E>> => {
      // A launch creates a thread or a worktree; those stay with upstream's send.
      if (value.input.bootstrap) return send(value);
      const turn = {
        ...value.input,
        commandId: value.input.commandId ?? CommandId.make(randomUUID()),
      };
      const { threadId, message } = turn;
      const setup = unsentSetupRef.current.get(threadId);
      const kept = AsyncResult.success(KEPT);
      const compacts = message.idleCompaction !== undefined;
      const rememberCompaction = (failure: AtomCommandResult<never, unknown>) => {
        unsentSetupRef.current.set(threadId, {
          ...setup,
          failure,
          compactCommandId: turn.commandId,
          compactMessageId: message.messageId,
        });
        return kept;
      };
      if (compacts && setup) return rememberCompaction(setup.failure);
      const draft =
        useComposerDraftStore.getState().sendingDraftsByThreadKey[
          composerTargetKey(composerDraftTarget)
        ];
      if (draft) sendingDrafts.set(message.messageId, draft);
      const deliver = async (): Promise<AtomCommandResult<A | typeof KEPT, E>> => {
        // The steps before it were lost, so sending now would run it with other settings.
        if (setup) {
          return (await storeLostTurn(turn, setup, undefined))
            ? kept
            : (setup.failure as AtomCommandResult<never, E>);
        }
        // Until the server answers, only this window's memory has a message that left; a reload
        // would lose it. The stored copy has its id, so a second delivery is recognised.
        let storing: Promise<boolean> | null = null;
        const slow = compacts
          ? undefined
          : setTimeout(() => {
              storing = storeLostTurn(turn, undefined, undefined);
            }, SLOW_ANSWER_MS);
        const result = await send({ ...value, input: { ...turn, resendAfterSocketLoss: false } });
        clearTimeout(slow);
        const stored = (await (storing as Promise<boolean> | null)) ?? false;
        if (result._tag !== "Failure") {
          if (stored) {
            await removeWebOutboxMessage(message.messageId, { allowSending: true }).catch(
              () => undefined,
            );
          }
          return result;
        }
        if (connectionWasLost(environmentId, result)) {
          if (compacts) return rememberCompaction(result as AtomCommandResult<never, unknown>);
          if (stored || (await storeLostTurn(turn, undefined, undefined))) return kept;
          // What cannot be stored keeps upstream's resend for as long as this window is open.
          return send({ ...value, input: turn });
        }
        const refusal = errorDisplayMessage(squashAtomCommandFailure(result), m);
        const reason = refusal ?? m(msg("Failed to send message."));
        if (stored) {
          await refuseWebOutboxMessage(message.messageId, reason);
          return kept;
        }
        // With messages waiting behind it, a refused one keeps its place so they do not overtake it.
        if (compacts || !hasWebOutboxBacklog(environmentId, threadId)) return result;
        return (await storeLostTurn(turn, undefined, reason)) ? kept : result;
      };
      return deliver().finally(() => {
        if (!compacts) unsentSetupRef.current.delete(threadId);
        sendingDrafts.delete(message.messageId);
      });
    };

  return {
    /** Takes the message if it cannot go out now. False leaves it to the normal send. */
    take,
    keepLostTurn,
    input: { ...input, persistThreadSettingsForNextTurn },
  };
}

/** Drafts of the sends on their way, by message, for the time their connection may get lost. */
const sendingDrafts = new Map<
  MessageId,
  ReturnType<typeof useComposerDraftStore.getState>["sendingDraftsByThreadKey"][string]
>();
