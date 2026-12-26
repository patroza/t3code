import type { UserInputAttachmentAnswerPayload } from "@t3tools/contracts/providerPolicy";
import { msg, type M } from "gt-i18n";

/** Fork: the answer as an answered question's row shows it, which says when it is not the user's. */
export const markAgentAnswer = (
  answer: Pick<UserInputAttachmentAnswerPayload, "answeredByAgent">,
  preview: string,
  resolve: M,
): string =>
  answer.answeredByAgent === true
    ? resolve(msg`Answered by an agent: ${{ answer: preview }}`)
    : preview;
