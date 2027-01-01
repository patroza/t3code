/** Fork: where a phone sends an answer given on a notification. See LeadAnswerFork.ts. */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { makeIdentityWsSession } from "../identity/identityWsHandlers.ts";
import { LEAD_ANSWER_PATH } from "./LeadAnswerFork.ts";
import { LeadPush } from "./LeadPushFork.ts";
import * as Orchestrator from "./Orchestrator.ts";

const MAX_BODY_BYTES = 32 * 1_024;

export const layer = HttpRouter.add(
  "POST",
  LEAD_ANSWER_PATH,
  Effect.gen(function* () {
    const push = Option.getOrNull(yield* Effect.serviceOption(LeadPush));
    const engine = yield* Orchestrator.OrchestratorV2;
    const { headers, text } = yield* HttpServerRequest.HttpServerRequest;
    if (push === null) return HttpServerResponse.empty({ status: 404 });
    // Some proxies leave the length out, so it is only a reason not to read.
    const announced = Number(headers["content-length"] ?? 0);
    const body = announced > MAX_BODY_BYTES ? null : yield* text;
    if (body === null || body.length > MAX_BODY_BYTES) {
      return HttpServerResponse.empty({ status: 413 });
    }
    const answered = yield* push.answer(
      {
        phoneId: headers["x-t3-phone"] ?? "",
        signature: headers["x-t3-signature"] ?? "",
        body,
      },
      // Carries the person this phone is signed in as, like an answer from the app.
      (sessionId, command) =>
        Effect.flatMap(makeIdentityWsSession(sessionId), ({ stampDispatch }) =>
          stampDispatch((stamped) => engine.dispatch(stamped))(command),
        ),
    );
    return answered === null
      ? HttpServerResponse.empty({ status: 401 })
      : HttpServerResponse.jsonUnsafe(answered);
  }).pipe(
    // Not a verdict: the phone tries again, and reports it when it runs out of time.
    Effect.catchCause((cause) =>
      Effect.logWarning("an answer from a notification could not be handled", { cause }).pipe(
        Effect.as(HttpServerResponse.empty({ status: 503 })),
      ),
    ),
  ),
);
