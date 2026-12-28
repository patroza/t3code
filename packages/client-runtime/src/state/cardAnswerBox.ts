/**
 * Fork: a thread's message box as the answer field of one question card, with all the box can do.
 * To the box it looks like a queued message that is being edited: a draft of its own, which leaves
 * the thread's unsent message alone. cardAnswers.ts sends it.
 */
import { type EnvironmentId, MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { UserInputAttachments } from "@t3tools/contracts/providerPolicy";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { isUserCardId, questionPreview } from "@t3tools/shared/userCards";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, type Msg } from "gt-i18n";

import { scopedThreadKey } from "../environment/scoped.ts";
import { threadKey } from "./entities.ts";
import {
  normalizeSelectedOptionValues,
  type PendingUserInputDraftAnswer,
} from "./pendingUserInput.ts";
import type { ThreadPendingUserInput, ThreadUserInputQuestion } from "./threadRequests.ts";

const PREFIX = "card-answer:";

/** One question of one card. Its draft is the same whichever thread's box it is opened in. */
export interface CardQuestion {
  readonly thread: ScopedThreadRef;
  readonly requestId: string;
  readonly questionId: string;
}

export const cardAnswerRunId = ({ thread, requestId, questionId }: CardQuestion): RunId =>
  RunId.make(
    `${PREFIX}${encodeURIComponent(JSON.stringify([thread.environmentId, thread.threadId, requestId, questionId]))}`,
  );
export const isCardAnswerRunId = (runId: string): boolean => runId.startsWith(PREFIX);

/** The request a draft of this kind belongs to, or null for any other key. */
export const cardAnswerRequest = (runId: string): CardQuestion | null => {
  if (!isCardAnswerRunId(runId)) return null;
  const [environmentId, threadId, requestId, questionId] = JSON.parse(
    decodeURIComponent(runId.slice(PREFIX.length)),
  ) as [ScopedThreadRef["environmentId"], ScopedThreadRef["threadId"], string, string];
  return { thread: { environmentId, threadId }, requestId, questionId };
};

export interface CardAnswerBox extends CardQuestion {
  /** The thread whose box answers: the lead, also for a card of a thread below it. */
  readonly box: ScopedThreadRef;
  readonly request: ThreadPendingUserInput;
  /** Opened from the list of what needs the user, which they go back to afterwards. */
  readonly fromList: boolean;
  /** What the clients' boxes take for the queued message they edit. */
  readonly edit: {
    readonly runId: RunId;
    readonly messageId: MessageId;
    readonly originalText: "";
    readonly existingAttachments: readonly [];
    readonly followsThreadSelection: true;
  };
}

/** By the key of the thread whose box it is. In memory, like the edit of a queued message. */
export const cardAnswerBoxesAtom = Atom.make<Readonly<Record<string, CardAnswerBox>>>({}).pipe(
  Atom.keepAlive,
);
const NO_BOX = Atom.make<CardAnswerBox | null>(null);
const boxFamily = Atom.family((key: string) =>
  Atom.make((get): CardAnswerBox | null => get(cardAnswerBoxesAtom)[key] ?? null),
);
export const cardAnswerBoxAtom = (box: ScopedThreadRef | null) =>
  box === null ? NO_BOX : boxFamily(threadKey(box));

/**
 * Where "Answer manually" leads from the list: the lead's box, or the thread's own. Null for an
 * agent's own question in its own thread, whose view asks it already.
 */
export function answerBoxOf(input: {
  readonly thread: ScopedThreadRef;
  readonly lead: ScopedThreadRef | null;
  /** The lead's own question has the place of its message box. */
  readonly leadAsks: boolean;
  readonly requestId: string;
  /** Its answer was refused, so its thread shows it on a card too. */
  readonly refused: boolean;
}): ScopedThreadRef | null {
  const box = input.lead === null || input.leadAsks ? input.thread : input.lead;
  const asksItself = threadKey(box) === threadKey(input.thread);
  return asksItself && !input.refused && !isUserCardId(input.requestId) ? null : box;
}

export function setCardAnswerBox(
  registry: AtomRegistry.AtomRegistry,
  box: ScopedThreadRef,
  question: Omit<CardAnswerBox, "box" | "edit"> | null,
): void {
  const { [threadKey(box)]: _previous, ...others } = registry.get(cardAnswerBoxesAtom);
  if (question === null) {
    registry.set(cardAnswerBoxesAtom, others);
    return;
  }
  const runId = cardAnswerRunId(question);
  registry.set(cardAnswerBoxesAtom, {
    ...others,
    [threadKey(box)]: {
      ...question,
      box,
      edit: {
        runId,
        messageId: MessageId.make(runId),
        originalText: "",
        existingAttachments: [],
        followsThreadSelection: true,
      },
    },
  });
}

/** The box that answers this request now, if any does. */
export const boxAnswering = (
  boxes: Readonly<Record<string, CardAnswerBox>>,
  requestId: string,
): CardAnswerBox | null => Object.values(boxes).find((box) => box.requestId === requestId) ?? null;

export interface LeaveOptions {
  /** Something else goes on in this thread, so the user is not led back to the list. */
  readonly stay?: boolean;
}
interface BoxActions {
  readonly send: (box: ScopedThreadRef) => Promise<string | null>;
  readonly leave: (box: ScopedThreadRef, options?: LeaveOptions) => boolean;
}
let actions: BoxActions | null = null;
/** cardAnswers.ts's hook. It sits above the message boxes, which cannot import it. */
export const handleBoxes = (next: BoxActions): void => void (actions = next);
/** Resolves to why nothing was sent, or null. */
export const sendCardAnswerBox = async (box: ScopedThreadRef): Promise<string | null> =>
  actions === null ? null : actions.send(box);
/** Makes the box the thread's again. False when it answers no card. */
export const leaveCardAnswerBox = (box: ScopedThreadRef, options?: LeaveOptions): boolean =>
  actions?.leave(box, options) ?? false;

/**
 * The phone apps' hook around their store of queued-message edits: a box that answers a card reads
 * as one, under the `environment:thread` key those stores use.
 */
export function withCardAnswerBoxes<
  Edit extends { readonly runId: RunId },
  Store extends {
    readonly atom: Atom.Atom<Readonly<Record<string, Edit>>>;
    readonly get: (threadKey: string | null) => Edit | null;
  },
>(registry: AtomRegistry.AtomRegistry, store: Store): Store {
  const answering = Atom.make((get): Readonly<Record<string, Edit>> => {
    const boxes = Object.values(get(cardAnswerBoxesAtom));
    return Object.fromEntries(
      // An edit's other fields say what a queued message had, and an answer starts with nothing.
      boxes.map(({ box, edit }) => [scopedThreadKey(box), edit as unknown as Edit]),
    );
  });
  const atom = Atom.make((get): Readonly<Record<string, Edit>> => {
    const edits = get(store.atom);
    const answers = get(answering);
    return Object.keys(answers).length === 0 ? edits : { ...edits, ...answers };
  });
  return {
    ...store,
    atom,
    get: (key: string | null) =>
      (key === null ? null : registry.get(answering)[key]) ?? store.get(key),
  };
}

/** The key of a card answer's draft: under the thread that asked, whichever box it is in. */
export const cardAnswerDraftKey = (
  runId: string,
  draftKey: (threadKey: string, runId: string) => string,
): string | null => {
  const asked = cardAnswerRequest(runId);
  return asked === null ? null : draftKey(scopedThreadKey(asked.thread), runId);
};

const isFileReference = (kind: string) => kind === "image" || kind === "file";
/** The draft's text without the chips of its files, which go along as files. */
export const withoutFileChips = (text: string): string =>
  replaceComposerContextReferences(text, ({ kind, source }) =>
    isFileReference(kind) ? "" : source,
  ).trim();

/** What a client's composer drafts do for the answers written in its message box. */
export interface AnswerDrafts {
  /** The text as the agent should read it, and the names of the files. */
  readonly read: (runId: RunId) => {
    readonly text: string;
    readonly files: ReadonlyArray<string>;
  };
  /** An image or a paste is still on its way into the draft. */
  readonly isPreparing: (runId: RunId) => boolean;
  readonly setText: (runId: RunId, text: string) => void;
  readonly clear: (runId: RunId) => void;
  /** Resolves once the drafts of the last run are read, where that takes a moment. */
  readonly loaded?: () => Promise<unknown>;
  /** A recording or its transcript is still on its way into this draft. */
  readonly isRecording: (runId: RunId) => boolean;
  /** A recording for this draft failed, and "retry" can still bring its text. */
  readonly canRetryRecording: (runId: RunId) => boolean;
  /** Adds the draft to this thread's unsent message, with images on their way, and clears it. */
  readonly moveToMessage: (runId: RunId, box: ScopedThreadRef) => void;
  /** Every draft of this kind on the device. */
  readonly runIds: () => ReadonlyArray<RunId>;
  /** Uploads the files to the server of the thread that asked. */
  readonly upload: (
    runId: RunId,
    environmentId: EnvironmentId,
    signal: AbortSignal,
  ) => Promise<
    | { readonly _tag: "Ready"; readonly attachments: UserInputAttachments[string] }
    | { readonly _tag: "Failed"; readonly reason: string }
  >;
  /** Leaves the box's thread for the list it was opened from, if it is still on screen. */
  readonly backToList: (box: ScopedThreadRef) => void;
}

const answerImagesLabel = (count: number): Msg | string =>
  count === 1 ? msg("1 file") : msg`${{ count }} files`;

type Written = Pick<PendingUserInputDraftAnswer, "customAnswer" | "attachmentCount">;
/** What boxes that were left still hold, for their cards to show. */
const leftInBoxesAtom = Atom.make<Readonly<Record<string, Written>>>({}).pipe(Atom.keepAlive);
const writtenKey = (requestId: string, questionId: string) =>
  JSON.stringify([requestId, questionId]);
export const setLeftInBox = (
  registry: AtomRegistry.AtomRegistry,
  { requestId, questionId }: Pick<CardQuestion, "requestId" | "questionId">,
  written: Written,
): void =>
  registry.update(leftInBoxesAtom, (all) => {
    const key = writtenKey(requestId, questionId);
    const { customAnswer, attachmentCount } = all[key] ?? {};
    return customAnswer === written.customAnswer && attachmentCount === written.attachmentCount
      ? all
      : { ...all, [key]: written };
  });
const leftInBoxFamily = Atom.family((key: string) =>
  Atom.make((get): Written | undefined => get(leftInBoxesAtom)[key]),
);
export const leftInBoxAtom = (requestId: string, questionId: string) =>
  leftInBoxFamily(writtenKey(requestId, questionId));

/** The line under a question: what is written for it and goes along with its answer. */
export function writtenLine(
  draft: PendingUserInputDraftAnswer | undefined,
  left: Written | undefined,
  m: (message: Msg | string) => string,
): string {
  const isLeft = !!left?.customAnswer?.trim() || (left?.attachmentCount ?? 0) > 0;
  const { customAnswer, attachmentCount = 0 } = (isLeft ? left : draft) ?? {};
  // Beside a text of its own, a card shows no option as picked.
  const picked = !isLeft && customAnswer?.trim() ? pickedLine(draft) : "";
  return [
    picked,
    customAnswer?.trim(),
    attachmentCount === 0 ? "" : m(answerImagesLabel(attachmentCount)),
  ]
    .filter(Boolean)
    .join(" · ");
}

export const pickedLine = (draft: PendingUserInputDraftAnswer | undefined): string =>
  (draft?.selectedOptionValues ?? []).join(", ");

/** The question the box answers, as plain text for one line. */
export const boxQuestionLine = ({ request, questionId }: CardAnswerBox): string =>
  questionPreview(request.questions.find(({ id }) => id === questionId)?.question ?? "");

/** Text can answer this question, so the card offers the box for it. */
export const takesTypedAnswer = (question: ThreadUserInputQuestion): boolean =>
  question.allowCustomAnswer !== false &&
  // Here only checked options count, and the text would go nowhere.
  !(question.multiSelect && question.required === true && question.minSelections !== undefined);

/**
 * What goes out for one question: the picked options and the typed text together. The two are only
 * joined here, so an answer that comes back can still change either.
 */
export function joinedAnswer(
  question: ThreadUserInputQuestion,
  draft: PendingUserInputDraftAnswer | undefined,
  content: { readonly text: string; readonly fileCount: number },
): PendingUserInputDraftAnswer {
  const text = content.text.trim() || (draft?.customAnswer ?? "").trim();
  const picked = normalizeSelectedOptionValues(question, draft?.selectedOptionValues);
  return {
    ...(text === ""
      ? { selectedOptionValues: picked }
      : { customAnswer: [picked.join(", "), text].filter(Boolean).join("\n\n") }),
    ...(content.fileCount === 0 ? {} : { attachmentCount: content.fileCount }),
  };
}
