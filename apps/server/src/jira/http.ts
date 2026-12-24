import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import {
  classifyWebhookBodyFailure,
  previewWebhookBody,
  WebhookDebugLog,
  type WebhookDebugAppendInput,
} from "../webhooks/WebhookDebugLog.ts";
import { isMonitoredJiraProject, routeJiraWebhook } from "./JiraBugReport.ts";
import { JiraAppConfig, isJiraProjectAllowed } from "./JiraAppConfig.ts";
import { JiraIssueBridge } from "./JiraIssueBridge.ts";
import {
  isAcceptedJiraCommentEvent,
  jiraDeliveryIdFor,
  JiraCommentWebhook,
  parseJiraAssignmentInvocation,
  parseJiraCommentInvocation,
  type JiraIssueInvocation,
} from "./JiraWebhookPayload.ts";
import { verifyJiraWebhookSecret } from "./JiraWebhookSecurity.ts";

const JIRA_WEBHOOK_PATH = "/api/jira/webhook";
const MAX_WEBHOOK_BODY_BYTES = 1_024 * 1_024;
const decodeCommentWebhook = Schema.decodeUnknownSync(Schema.fromJsonString(JiraCommentWebhook));

type ParsedWebhook =
  | { readonly _tag: "invalid"; readonly reason: string }
  | { readonly _tag: "ignored"; readonly reason: string }
  | { readonly _tag: "invocation"; readonly invocation: JiraIssueInvocation };

function parseWebhook(body: string, mention: string, botAccountId: string | null): ParsedWebhook {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    json = null;
  }
  if (json !== null) {
    const assignment = parseJiraAssignmentInvocation(json, mention, { botAccountId });
    if (assignment._tag !== "not_assignment") return assignment;
  }

  const payload = (() => {
    try {
      return decodeCommentWebhook(body);
    } catch {
      return null;
    }
  })();
  if (payload === null) {
    const failure = classifyWebhookBodyFailure(body);
    return {
      _tag: "invalid",
      reason: failure.detail ? `${failure.reason}: ${failure.detail}` : failure.reason,
    };
  }

  // Accept missing webhookEvent (Automation often omits it). Allow created + updated.
  if (!isAcceptedJiraCommentEvent(payload.webhookEvent)) {
    return {
      _tag: "ignored",
      reason: `unsupported_webhook_event=${payload.webhookEvent ?? ""}`,
    };
  }

  const invocation = parseJiraCommentInvocation(payload, mention, { botAccountId });
  if (invocation === null) {
    return {
      _tag: "ignored",
      reason: `no_invocation mention=${mention} issue=${payload.issue.key}`,
    };
  }
  return { _tag: "invocation", invocation };
}

export const jiraWebhookRouteLayer = HttpRouter.add(
  "POST",
  JIRA_WEBHOOK_PATH,
  Effect.gen(function* () {
    const config = yield* JiraAppConfig;
    const debugLog = yield* WebhookDebugLog;

    const logDebug = (input: WebhookDebugAppendInput) =>
      debugLog.append(input).pipe(Effect.ignore, Effect.forkDetach);

    if (!config.enabled) {
      yield* logDebug({
        outcome: "disabled_404",
        status: 404,
        reason: `missing=${config.missing.join(",")}`,
        bodyBytes: 0,
      });
      return HttpServerResponse.empty({ status: 404 });
    }

    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
    const { bodyBytes, bodyPreview } = previewWebhookBody(body);

    if (bodyBytes > MAX_WEBHOOK_BODY_BYTES) {
      yield* logDebug({
        outcome: "too_large_413",
        status: 413,
        reason: `bodyBytes=${bodyBytes}`,
        bodyBytes,
      });
      return HttpServerResponse.text("Payload Too Large", { status: 413 });
    }

    if (
      !verifyJiraWebhookSecret({
        secret: config.webhookSecret,
        authorizationHeader: request.headers["authorization"],
        t3SecretHeader: request.headers["x-t3-webhook-secret"],
        body,
        signatureHeader: request.headers["x-hub-signature-256"],
      })
    ) {
      yield* logDebug({
        outcome: "unauthorized_401",
        status: 401,
        reason: "secret_mismatch",
        bodyBytes,
        bodyPreview,
        mention: config.mention,
      });
      return HttpServerResponse.text("Unauthorized", { status: 401 });
    }

    const routed = routeJiraWebhook(body);
    if (routed._tag === "ignore") {
      yield* logDebug({
        outcome: "ignored_202",
        status: 202,
        reason: routed.reason,
        bodyBytes,
        bodyPreview,
        mention: config.mention,
      });
      return HttpServerResponse.empty({ status: 202 });
    }
    if (routed._tag === "bug") {
      const report = routed.report;
      if (!isMonitoredJiraProject(report.projectKey, config.projectMap, config.allowedProjects)) {
        yield* Effect.logInfo("Ignoring Jira bug outside the configured spaces", {
          issueKey: report.issueKey,
          projectKey: report.projectKey,
        });
        yield* logDebug({
          outcome: "project_denied_202",
          status: 202,
          reason: `bug_project_not_monitored=${report.projectKey}`,
          bodyBytes,
          issueKey: report.issueKey,
          projectKey: report.projectKey,
          webhookEvent: "jira:issue_created",
          mention: config.mention,
        });
        return HttpServerResponse.empty({ status: 202 });
      }
      const deliveryId = `jira-issue-created:${report.issueKey}:${report.issueId}`;
      yield* logDebug({
        outcome: "accepted_202",
        status: 202,
        bodyBytes,
        deliveryId,
        issueKey: report.issueKey,
        projectKey: report.projectKey,
        webhookEvent: "jira:issue_created",
        mention: config.mention,
      });
      const bridge = yield* JiraIssueBridge;
      yield* Effect.forkDetach(
        bridge.handleBug({ deliveryId, report }).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Jira bug report delivery failed", {
              deliveryId,
              issueKey: report.issueKey,
              cause,
            }),
          ),
        ),
      );
      return HttpServerResponse.empty({ status: 202 });
    }

    const parsed = parseWebhook(body, config.mention, config.botAccountId);
    if (parsed._tag === "invalid") {
      yield* Effect.logWarning("Jira webhook invalid payload", {
        reason: parsed.reason,
        bodyBytes,
      });
      yield* logDebug({
        outcome: "invalid_400",
        status: 400,
        reason: parsed.reason,
        bodyBytes,
        bodyPreview,
        mention: config.mention,
      });
      return HttpServerResponse.text("Invalid payload", { status: 400 });
    }
    if (parsed._tag === "ignored") {
      yield* logDebug({
        outcome: "ignored_202",
        status: 202,
        reason: parsed.reason,
        bodyBytes,
        bodyPreview,
        mention: config.mention,
      });
      return HttpServerResponse.empty({ status: 202 });
    }

    const { invocation } = parsed;
    if (!isJiraProjectAllowed(config.allowedProjects, invocation.projectKey)) {
      yield* Effect.logWarning("Ignoring Jira webhook from unauthorized project", {
        issueKey: invocation.issueKey,
        projectKey: invocation.projectKey,
      });
      yield* logDebug({
        outcome: "project_denied_202",
        status: 202,
        reason: `project_not_allowed=${invocation.projectKey}`,
        bodyBytes,
        issueKey: invocation.issueKey,
        projectKey: invocation.projectKey,
        webhookEvent: invocation.webhookEvent,
        commentId: invocation.commentId,
        mention: config.mention,
      });
      return HttpServerResponse.empty({ status: 202 });
    }

    const headerDeliveryId =
      request.headers["x-atlassian-webhook-identifier"] ??
      request.headers["x-request-id"] ??
      undefined;
    const deliveryId = jiraDeliveryIdFor({ invocation, headerDeliveryId });

    yield* logDebug({
      outcome: "accepted_202",
      status: 202,
      bodyBytes,
      deliveryId,
      issueKey: invocation.issueKey,
      projectKey: invocation.projectKey,
      webhookEvent: invocation.webhookEvent,
      commentId: invocation.commentId,
      prompt: invocation.prompt.slice(0, 500),
      commentText: invocation.commentText.slice(0, 500),
      actorDisplayName: invocation.actorDisplayName,
      actorAccountId: invocation.actorAccountId,
      mention: config.mention,
    });

    const bridge = yield* JiraIssueBridge;
    yield* Effect.forkDetach(
      bridge.handle({ deliveryId, invocation }).pipe(
        Effect.catchCause((cause) =>
          Effect.logError("Jira webhook delivery failed", {
            deliveryId,
            issueKey: invocation.issueKey,
            commentSurface: invocation.commentSurface,
            cause,
          }),
        ),
      ),
    );

    return HttpServerResponse.empty({ status: 202 });
  }),
);
