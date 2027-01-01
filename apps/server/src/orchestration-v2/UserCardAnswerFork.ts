/** Fork: who answered a question, so that no agent's answer reads as the user's. */
import type {
  OrchestrationV2Command,
  OrchestrationV2ConversationMessage,
  OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import { answeredCardOf, isQuestionAnswerMessageId, isUserCardId } from "@t3tools/shared/userCards";
import * as Effect from "effect/Effect";

type Respond = Extract<OrchestrationV2Command, { readonly type: "runtime-request.respond" }>;

/**
 * Why this answer is refused. `createdBy` is the server's own stamp: "user" comes only from a
 * signed-in client's connection, whatever the command says.
 */
export const refusedCardAnswer = (command: Respond): string | null =>
  isUserCardId(command.requestId) && command.decision !== "cancel" && command.createdBy !== "user"
    ? "Only the user can answer this card."
    : null;

/** The mark every client shows on the answered question. */
export const answeredByAgent = ({ createdBy }: Respond) =>
  createdBy === "agent" ? { answeredByAgent: true as const } : {};

/** Where the user's answer came from, as on a message they type. */
export const answerSource = ({ createdBy, source }: Respond) =>
  createdBy === "user" && source !== undefined ? { source } : {};

/** An agent's answer to a question answered by message goes out as that agent's message. */
export const answerSender = (command: Respond) => {
  const { createdBy, answeredBy } = command;
  return createdBy !== "agent"
    ? answerSource(command)
    : {
        createdBy: "agent" as const,
        ...(answeredBy === undefined
          ? {}
          : answeredBy.environmentId === undefined
            ? { senderThreadId: answeredBy.threadId }
            : {
                linkedSender: {
                  environmentId: answeredBy.environmentId,
                  threadId: answeredBy.threadId,
                  title: answeredBy.title ?? "",
                },
              }),
      };
};

export const CARD_ANSWER_NOTE =
  "[T3 Code: the user answered your card, which closed it. There is nothing to withdraw.]";

/** Without it an agent takes the answer for a typed message, and its card for one still open. */
export const withCardAnswerNote = (messageId: string, text: string): string =>
  answeredCardOf(messageId) === null ? text : `${CARD_ANSWER_NOTE}\n\n${text}`;

/** An answer that waits in the queue as the user's words. An agent may not reword it. */
export const isUsersQueuedAnswer = (
  message: Pick<OrchestrationV2ConversationMessage, "id" | "createdBy"> | undefined,
): boolean =>
  message !== undefined && message.createdBy === "user" && isQuestionAnswerMessageId(message.id);

/**
 * Whether a thread that ended its turn still waits on an `ask_user` card. A linked machine that
 * delegated its task keeps following it then, so its lead shows the card and hears the result.
 */
export const awaitsUserCard = <Input, E, R>(
  read: (
    input: Input,
    records: readonly ["runtimeRequests"],
    filter: { readonly runtimeRequestStatuses: readonly ["pending"] },
  ) => Effect.Effect<
    { readonly runtimeRequests: ReadonlyArray<Pick<OrchestrationV2RuntimeRequest, "id">> },
    E,
    R
  >,
  input: Input,
) =>
  Effect.map(
    read(input, ["runtimeRequests"], { runtimeRequestStatuses: ["pending"] }),
    ({ runtimeRequests }) => runtimeRequests.some((request) => isUserCardId(request.id)),
  );

/** The open questions a delegating agent may hear of. Only the user answers an `ask_user` card. */
export const agentQuestions = <Request extends Pick<OrchestrationV2RuntimeRequest, "id" | "kind">>(
  requests: ReadonlyArray<Request>,
): ReadonlyArray<Request> =>
  requests.filter(({ id, kind }) => kind === "user_input" && !isUserCardId(id));
