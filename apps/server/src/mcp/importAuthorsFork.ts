import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
} from "@t3tools/contracts/orchestratorMcp";

/**
 * Fork: whether an import leaves open who wrote its prompts. Older versions send what an agent or
 * T3 wrote like the user's own words, and here nothing could tell them apart any more.
 */
export const hasUnknownAuthors = (input: OrchestratorMcpThreadImportInput): boolean =>
  input.source.authorsKnown !== true &&
  input.messages.some((message) => message.role === "user") &&
  !input.messages.some((message) => message.sender !== undefined);

export const unknownAuthors = new OrchestratorMcpFailure({
  code: "invalid_request",
  message:
    "The machine this thread comes from does not say who wrote its messages. Update T3 Code there, then move the thread again.",
});
