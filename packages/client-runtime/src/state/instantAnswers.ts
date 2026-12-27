/**
 * Fork: answers given inside a thread go through cardAnswers.ts, like those on cards. The apps wrap
 * their commands with this, so the views that call them stay as they are.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import type {
  DismissThreadUserInputInput,
  RespondToThreadApprovalInput,
  RespondToThreadUserInputInput,
} from "../operations/commands.ts";
import type { AtomCommand } from "./runtime.ts";

interface Target<Input> {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}

/** Each gets the plain command too, for what it does not take over. */
export interface AnswerTaker {
  readonly question: <A, E>(
    target: Target<DismissThreadUserInputInput & Partial<RespondToThreadUserInputInput>>,
    plain: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E>;
  readonly approval: <A, E>(
    target: Target<RespondToThreadApprovalInput>,
    plain: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E>;
}

let taker: AnswerTaker | null = null;
/** The sender's hook. It is built from the commands, so they cannot import it. */
export const takeAnswers = (next: AnswerTaker) => void (taker = next);

const through = <Input, A, E>(
  command: AtomCommand<Input, A, E>,
  take: (taker: AnswerTaker, target: Input, plain: Effect.Effect<A, E>) => Effect.Effect<A, E>,
): AtomCommand<Input, A, E> => ({
  get label() {
    return command.label;
  },
  run: (registry, target) =>
    Effect.suspend(() => {
      const plain = Effect.suspend(() => command.run(registry, target));
      return taker === null ? plain : take(taker, target, plain);
    }),
});

const plainCommands = new WeakMap<object, object>();
/** The commands under `withInstantAnswers`, for the sender itself. */
export const withoutInstantAnswers = <Commands extends object>(commands: Commands): Commands =>
  (plainCommands.get(commands) as Commands | undefined) ?? commands;

export function withInstantAnswers<
  AnswerA,
  AnswerE,
  DismissA,
  DismissE,
  ApproveA,
  ApproveE,
  Commands extends {
    readonly respondToUserInput: AtomCommand<
      Target<RespondToThreadUserInputInput>,
      AnswerA,
      AnswerE
    >;
    readonly dismissUserInput: AtomCommand<Target<DismissThreadUserInputInput>, DismissA, DismissE>;
    readonly respondToApproval: AtomCommand<
      Target<RespondToThreadApprovalInput>,
      ApproveA,
      ApproveE
    >;
  },
>(commands: Commands): Commands {
  const wrapped: Commands = {
    ...commands,
    respondToUserInput: through(commands.respondToUserInput, (to, target, plain) =>
      to.question(target, plain),
    ),
    dismissUserInput: through(commands.dismissUserInput, (to, target, plain) =>
      to.question(target, plain),
    ),
    respondToApproval: through(commands.respondToApproval, (to, target, plain) =>
      to.approval(target, plain),
    ),
  };
  plainCommands.set(wrapped, commands);
  return wrapped;
}
