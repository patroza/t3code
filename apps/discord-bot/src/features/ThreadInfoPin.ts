// oxlint-disable effecttsgo/global-fetch, effecttsgo/unknown-in-effect-catch, effecttsgo/any-unknown-in-error-context -- talks HTTP through the platform fetch; fork integration code written against the earlier Effect diagnostics
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { readJiraBareKeyProjects } from "@t3tools/shared/jiraBareKeyProjects";
import { DiscordConfig, DiscordREST } from "dfx";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import type { DiscordBotConfig } from "../config.ts";
import { resolveGitHubUrlForWorkspace } from "../presentation/githubLinks.ts";
import {
  excludeBotOnlyKeysAcrossLinks,
  linkNeedsJiraRoleScan,
  splitJiraKeysForPinAndLink,
} from "../presentation/jiraKeyRoles.ts";
import {
  extractJiraIssueKeysFromDiscordMessage,
  jiraIssueKeysAfterExcludingSentryFalsePositives,
  mergeJiraIssueKeys,
  jiraIssueKeysMaskedBySentryContext,
} from "../presentation/jiraLinks.ts";
import {
  extractSentryIssueUrlsFromDiscordMessage,
  mergeSentryIssueUrls,
} from "../presentation/sentryLinks.ts";
import {
  buildDiscordThreadJumpUrl,
  buildT3WebThreadUrl,
  ensureDiscordPrAttributionFooters,
  formatDiscordPrAttributionFooter,
  starterDisplayName,
  starterUserId,
  type DiscordThreadStarterLike,
} from "../presentation/discordPrAttribution.ts";
import {
  extractPullRequestUrlsFromDiscordMessage,
  mergePullRequestUrls,
  normalizeGithubRepoSlug,
} from "../presentation/prLinks.ts";
import { SUPPRESS_EMBEDS_FLAG } from "../presentation/suppressEmbeds.ts";
import {
  applyModelHistoryUpdate,
  formatModelSelectionLine,
  formatThreadInfoModelLine,
  isThreadInfoPinContent,
  renderThreadInfoPin,
  type ThreadInfoPinRenderInput,
  type ThreadModelHistory,
} from "../presentation/threadInfoPin.ts";
import { messageUpdateError } from "./BotResponseTransport.ts";
import { ThreadLinkStore, type ThreadLink } from "../store/ThreadLinkStore.ts";
import { T3Session } from "../t3/T3Session.ts";

interface DiscordMessageSummary {
  readonly id: string;
  readonly content?: string | null;
  readonly embeds?: ReadonlyArray<{
    readonly url?: string | null;
    readonly title?: string | null;
    readonly description?: string | null;
    readonly author?: { readonly name?: string | null } | null;
    readonly footer?: { readonly text?: string | null } | null;
  }> | null;
  readonly author?: {
    readonly id?: string;
    readonly bot?: boolean;
    readonly username?: string;
    readonly global_name?: string | null;
  } | null;
  readonly timestamp?: string | null;
}

interface DiscordChannelSummary {
  readonly id: string;
  readonly name?: string | null;
  readonly parent_id?: string | null;
  readonly owner_id?: string | null;
}

export interface ThreadInfoPinMessageRef {
  readonly channelId: string;
  readonly messageId: string;
  readonly jiraIssueKeys: ReadonlyArray<string>;
  readonly sentryIssueUrls: ReadonlyArray<string>;
  readonly prUrls: ReadonlyArray<string>;
}

async function discordApiJson<T>(input: {
  readonly baseUrl: string;
  readonly botToken: string;
  readonly path: string;
  readonly method?: string;
  readonly body?: unknown;
}): Promise<T> {
  const response = await globalThis.fetch(`${input.baseUrl.replace(/\/+$/u, "")}${input.path}`, {
    method: input.method ?? "GET",
    headers: {
      Authorization: `Bot ${input.botToken}`,
      "Content-Type": "application/json",
      "User-Agent": "DiscordBot (t3-discord-bot, 0.0.0)",
    },
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw Object.assign(
      new Error(
        `Discord API ${input.method ?? "GET"} ${input.path} failed (${response.status}): ${body}`,
      ),
      { statusCode: response.status },
    );
  }
  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}

async function discordApiVoid(input: {
  readonly baseUrl: string;
  readonly botToken: string;
  readonly path: string;
  readonly method: string;
}): Promise<void> {
  const response = await globalThis.fetch(`${input.baseUrl.replace(/\/+$/u, "")}${input.path}`, {
    method: input.method,
    headers: {
      Authorization: `Bot ${input.botToken}`,
      "User-Agent": "DiscordBot (t3-discord-bot, 0.0.0)",
    },
  });
  if (!response.ok && response.status !== 204) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Discord API ${input.method} ${input.path} failed (${response.status}): ${body}`,
    );
  }
}

function t3WebThreadUrl(webUiBaseUrl: string | undefined, threadId: string): string | null {
  if (webUiBaseUrl === undefined) return null;
  return `${webUiBaseUrl.replace(/\/$/u, "")}/?thread=${threadId}`;
}

export function modelHistoryFromLink(
  link:
    | Pick<ThreadLink, "initialModelLine" | "currentModelLine" | "modelSinceAt">
    | null
    | undefined,
): ThreadModelHistory {
  return {
    initialModelLine: link?.initialModelLine ?? null,
    currentModelLine: link?.currentModelLine ?? null,
    modelSinceAt: link?.modelSinceAt ?? null,
  };
}

export function buildThreadInfoRenderInput(input: {
  readonly modelSelection?:
    | { readonly instanceId: string; readonly model: string }
    | null
    | undefined;
  /** When set, preferred over a bare modelSelection line (includes since/started-with). */
  readonly modelHistory?: ThreadModelHistory | null | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly baseBranchLabel?: string | null | undefined;
  readonly local?: boolean | undefined;
  readonly workspaceStatus?: "preparing" | "failed" | undefined;
  readonly webLink?: string | null | undefined;
  readonly extraLines?: ReadonlyArray<string | null | undefined> | undefined;
  readonly sentryIssueUrls?: ReadonlyArray<string> | undefined;
  readonly jiraIssueKeys?: ReadonlyArray<string> | undefined;
  readonly jiraBrowseBaseUrl?: string | undefined;
  readonly prUrls?: ReadonlyArray<string> | undefined;
  readonly channelGithubRepoSlug?: string | null | undefined;
  readonly titleLine?: string | null | undefined;
}): ThreadInfoPinRenderInput {
  const modelLineFromHistory =
    input.modelHistory === null || input.modelHistory === undefined
      ? null
      : formatThreadInfoModelLine(input.modelHistory);
  const modelLine =
    modelLineFromHistory ??
    (input.modelSelection === null || input.modelSelection === undefined
      ? null
      : formatModelSelectionLine(input.modelSelection));

  let worktreeLine: string | null = null;
  if (input.local === true) {
    worktreeLine = "Mode: local (no worktree)";
  } else if (input.worktreePath !== null && input.worktreePath !== undefined) {
    worktreeLine = `Worktree: \`${input.worktreePath}\``;
  } else if (input.baseBranchLabel !== null && input.baseBranchLabel !== undefined) {
    worktreeLine = `Worktree off \`${input.baseBranchLabel}\``;
  }

  if (input.workspaceStatus !== undefined) {
    const statusLine =
      input.workspaceStatus === "preparing" ? "Preparing workspace…" : "Workspace setup failed.";
    worktreeLine = input.worktreePath
      ? `Worktree: \`${input.worktreePath}\`\n${statusLine}`
      : statusLine;
  }

  return {
    modelLine,
    worktreeLine,
    webLink: input.webLink ?? null,
    extraLines: [...(input.titleLine ? [input.titleLine] : []), ...(input.extraLines ?? [])],
    sentryIssueUrls: input.sentryIssueUrls ?? [],
    jiraIssueKeys: input.jiraIssueKeys ?? [],
    jiraBrowseBaseUrl: input.jiraBrowseBaseUrl,
    prUrls: input.prUrls ?? [],
    channelGithubRepoSlug: input.channelGithubRepoSlug ?? null,
  };
}

/**
 * Resolve the channel/project GitHub `owner/repo` for PR label disambiguation.
 * Prefers the thread worktree, then the linked project workspace root.
 */
const resolveChannelGithubRepoSlug = Effect.fn("ThreadInfoPin.resolveChannelGithubRepoSlug")(
  function* (input: {
    readonly worktreePath?: string | null | undefined;
    readonly projectId?: ProjectId | string | null | undefined;
  }) {
    const t3 = yield* T3Session;
    let cwd =
      input.worktreePath !== null &&
      input.worktreePath !== undefined &&
      input.worktreePath.trim() !== ""
        ? input.worktreePath
        : null;

    if (cwd === null && input.projectId !== null && input.projectId !== undefined) {
      const project = yield* t3.getProjectShell(input.projectId as ProjectId);
      const root = project?.workspaceRoot?.trim() ?? "";
      cwd = root.length > 0 ? root : null;
    }

    if (cwd === null) return null;

    const githubUrl = yield* Effect.tryPromise({
      try: () => resolveGitHubUrlForWorkspace(cwd),
      catch: () => null as string | null,
    }).pipe(Effect.orElseSucceed(() => null as string | null));

    return normalizeGithubRepoSlug(githubUrl);
  },
);

/**
 * Load Discord thread starter (public-thread parent message or oldest thread message)
 * and the current thread title for hardcoded PR attribution footers.
 */
const loadDiscordThreadAttributionContext = Effect.fn(
  "ThreadInfoPin.loadDiscordThreadAttributionContext",
)(function* (input: {
  readonly discordThreadId: string;
  readonly parentChannelId: string | null;
  readonly guildId: string;
  readonly baseUrl: string;
  readonly botToken: string;
}) {
  const channel = yield* Effect.tryPromise({
    try: () =>
      discordApiJson<DiscordChannelSummary>({
        baseUrl: input.baseUrl,
        botToken: input.botToken,
        path: `/channels/${input.discordThreadId}`,
      }),
    catch: (cause) => cause,
  }).pipe(Effect.orElseSucceed((): DiscordChannelSummary | null => null));

  const parentChannelId =
    input.parentChannelId ??
    (channel?.parent_id !== null && channel?.parent_id !== undefined && channel.parent_id !== ""
      ? channel.parent_id
      : null);

  let starter: DiscordThreadStarterLike | null = null;
  if (parentChannelId !== null) {
    // Public threads created from a message use the starter message id as the thread id.
    starter = yield* Effect.tryPromise({
      try: () =>
        discordApiJson<DiscordMessageSummary>({
          baseUrl: input.baseUrl,
          botToken: input.botToken,
          path: `/channels/${parentChannelId}/messages/${input.discordThreadId}`,
        }),
      catch: (cause) => cause,
    }).pipe(
      Effect.map((message): DiscordThreadStarterLike => ({
        id: message.id,
        author: {
          id: message.author?.id,
          username: message.author?.username,
          displayName: message.author?.global_name ?? message.author?.username,
        },
      })),
      Effect.orElseSucceed((): DiscordThreadStarterLike | null => null),
    );
  }

  if (starter === null) {
    const listed = yield* Effect.tryPromise({
      try: () =>
        discordApiJson<ReadonlyArray<DiscordMessageSummary>>({
          baseUrl: input.baseUrl,
          botToken: input.botToken,
          path: `/channels/${input.discordThreadId}/messages?limit=5&after=0`,
        }),
      catch: (cause) => cause,
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<DiscordMessageSummary> => []));

    const oldest = listed.at(-1) ?? listed[0];
    if (oldest !== undefined) {
      starter = {
        id: oldest.id,
        author: {
          id: oldest.author?.id,
          username: oldest.author?.username,
          displayName: oldest.author?.global_name ?? oldest.author?.username,
        },
      };
    }
  }

  const threadTitle =
    channel?.name !== null && channel?.name !== undefined && channel.name.trim() !== ""
      ? channel.name.trim()
      : "Discord thread";

  const userId = starterUserId(starter);
  if (userId === null) return null;

  return {
    footer: formatDiscordPrAttributionFooter({
      starterDisplayName: starterDisplayName(starter),
      starterUserId: userId,
      threadTitle,
      threadJumpUrl: buildDiscordThreadJumpUrl({
        guildId: input.guildId,
        discordThreadId: input.discordThreadId,
        messageId: starter?.id ?? null,
      }),
    }),
    threadTitle,
    starterUserId: userId,
  } as const;
});

/**
 * When GitHub PR URLs are observed on a Discord-linked thread, hard-append the
 * Discord attribution footer using the **thread starter** + thread title.
 * Idempotent (skips bodies that already have the footer). Best-effort only.
 */
const ensureAttributionFootersForIncomingPrs = Effect.fn(
  "ThreadInfoPin.ensureAttributionFootersForIncomingPrs",
)(function* (input: {
  readonly discordThreadId: string;
  readonly link: ThreadLink | null;
  readonly incomingPrUrls: ReadonlyArray<string>;
  readonly webUiBaseUrl?: string | undefined;
  readonly publicWebUiBaseUrl?: string | undefined;
}) {
  const prUrls = mergePullRequestUrls([], input.incomingPrUrls);
  if (prUrls.length === 0) return;

  const links = yield* ThreadLinkStore;
  const link = input.link ?? (yield* links.getByDiscordThreadId(input.discordThreadId));
  if (link === null) {
    yield* Effect.logWarning("Skipping Discord PR attribution footer: no thread link", {
      discordThreadId: input.discordThreadId,
      prCount: prUrls.length,
    });
    return;
  }

  const discordConfig = yield* DiscordConfig.DiscordConfig;
  const botToken = Redacted.value(discordConfig.token);
  const baseUrl = discordConfig.rest.baseUrl;

  const attribution = yield* loadDiscordThreadAttributionContext({
    discordThreadId: input.discordThreadId,
    parentChannelId: link.channelId,
    guildId: link.guildId,
    baseUrl,
    botToken,
  });
  if (attribution === null) {
    yield* Effect.logWarning("Skipping Discord PR attribution footer: no thread starter", {
      discordThreadId: input.discordThreadId,
      prCount: prUrls.length,
    });
    return;
  }

  const t3FullThreadUrl = buildT3WebThreadUrl(input.webUiBaseUrl, link.t3ThreadId);

  const results = yield* Effect.tryPromise({
    try: () =>
      ensureDiscordPrAttributionFooters({
        prUrls,
        footer: attribution.footer,
        t3FullThreadUrl,
        publicWebUiBaseUrl: input.publicWebUiBaseUrl,
      }),
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Discord PR attribution footer ensure failed", {
        discordThreadId: input.discordThreadId,
        error: String(error),
      }).pipe(Effect.as([] as const)),
    ),
  );

  for (const result of results) {
    if (result.status === "updated") {
      yield* Effect.logInfo("Appended Discord PR attribution footer", {
        discordThreadId: input.discordThreadId,
        prUrl: result.url,
        threadTitle: attribution.threadTitle,
        starterUserId: attribution.starterUserId,
      });
    } else if (result.status === "error") {
      yield* Effect.logWarning("Failed to append Discord PR attribution footer", {
        discordThreadId: input.discordThreadId,
        prUrl: result.url,
        detail: result.detail ?? null,
      });
    }
  }
});

/**
 * Create or update the pinned thread-info message and ensure it stays pinned.
 */
export const ensureThreadInfoPin = Effect.fn("ThreadInfoPin.ensureThreadInfoPin")(
  function* (input: {
    readonly channelId: string;
    readonly content: string;
    readonly existingMessageId?: string | null;
  }) {
    const discordConfig = yield* DiscordConfig.DiscordConfig;
    const botToken = Redacted.value(discordConfig.token);
    const baseUrl = discordConfig.rest.baseUrl;

    const pinned = yield* Effect.tryPromise({
      try: () =>
        discordApiJson<ReadonlyArray<DiscordMessageSummary>>({
          baseUrl,
          botToken,
          path: `/channels/${input.channelId}/pins`,
        }),
      catch: (cause) => cause,
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<DiscordMessageSummary> => []));

    const infoPins = pinned.filter((message) => isThreadInfoPinContent(message.content));
    const existingFromPins = infoPins[0] ?? null;
    const stale = infoPins.slice(1);

    let messageId =
      input.existingMessageId && input.existingMessageId.trim() !== ""
        ? input.existingMessageId
        : (existingFromPins?.id ?? null);

    // Prefer the stored id when still present among pins or when it still exists.
    if (messageId !== null) {
      const storedId = messageId;
      const patchError = yield* Effect.tryPromise({
        try: () =>
          discordApiJson({
            baseUrl,
            botToken,
            path: `/channels/${input.channelId}/messages/${storedId}`,
            method: "PATCH",
            body: { content: input.content, flags: SUPPRESS_EMBEDS_FLAG },
          }),
        catch: (cause) => cause,
      }).pipe(
        Effect.as(null),
        Effect.catch((cause) => Effect.succeed(cause)),
      );

      if (patchError !== null) {
        // Only a deleted message may be replaced; any other failure keeps the card to avoid duplicates.
        const missing = messageUpdateError(patchError).reason === "message-not-found";
        const fallback = existingFromPins?.id ?? null;
        messageId =
          fallback !== null && fallback !== storedId ? fallback : missing ? null : storedId;
        if (messageId === storedId) {
          yield* Effect.logWarning("Thread info update failed; keeping the existing message", {
            channelId: input.channelId,
            messageId,
            error: String(patchError),
          });
        } else if (messageId !== null) {
          yield* Effect.tryPromise({
            try: () =>
              discordApiJson({
                baseUrl,
                botToken,
                path: `/channels/${input.channelId}/messages/${messageId}`,
                method: "PATCH",
                body: { content: input.content, flags: SUPPRESS_EMBEDS_FLAG },
              }),
            catch: (cause) => cause,
          });
        }
      }
    }

    if (messageId === null) {
      const created = yield* Effect.tryPromise({
        try: () =>
          discordApiJson<{ readonly id: string }>({
            baseUrl,
            botToken,
            path: `/channels/${input.channelId}/messages`,
            method: "POST",
            body: { content: input.content, flags: SUPPRESS_EMBEDS_FLAG },
          }),
        catch: (cause) => cause,
      });
      messageId = created.id;
    }

    // Ensure pin (idempotent PUT).
    yield* Effect.tryPromise({
      try: () =>
        discordApiVoid({
          baseUrl,
          botToken,
          path: `/channels/${input.channelId}/pins/${messageId}`,
          method: "PUT",
        }),
      catch: (cause) => cause,
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Failed to pin thread info message", {
          channelId: input.channelId,
          messageId,
          error: String(error),
        }),
      ),
    );

    for (const message of stale) {
      if (message.id === messageId) continue;
      yield* Effect.tryPromise({
        try: () =>
          discordApiVoid({
            baseUrl,
            botToken,
            path: `/channels/${input.channelId}/pins/${message.id}`,
            method: "DELETE",
          }),
        catch: (cause) => cause,
      }).pipe(Effect.ignore);
    }

    return {
      channelId: input.channelId,
      messageId,
    } as const;
  },
);

/**
 * Prefixes from the linked project's t3.json.
 * `null` when the project or its file cannot be read, so a pin refresh does not drop stored keys.
 * A resolved project with no file, or a file that omits `jiraProjects`, is `[]` (links only).
 */
const bareKeyProjectsForDiscordLink = Effect.fn("ThreadInfoPin.bareKeyProjectsForDiscordLink")(
  function* (projectId: string | undefined) {
    if (projectId === undefined || projectId.length === 0) return null;
    const t3 = yield* T3Session;
    const project = yield* t3.getProjectShell(projectId as ProjectId);
    if (project === null) return null;
    return readJiraBareKeyProjects(project.workspaceRoot);
  },
);

/**
 * Persist any newly observed Jira keys / Sentry / PR URLs, then create/update + pin the thread-info message.
 */
export const upsertThreadInfoPin = Effect.fn("ThreadInfoPin.upsertThreadInfoPin")(
  function* (input: {
    readonly discordThreadId: string;
    readonly t3ThreadId: string;
    readonly botConfig: DiscordBotConfig;
    readonly incomingJiraKeys?: ReadonlyArray<string>;
    /** Sentry short ids that were previously stored as Jira keys and should be dropped. */
    readonly dropJiraIssueKeys?: ReadonlyArray<string>;
    readonly incomingSentryIssueUrls?: ReadonlyArray<string>;
    readonly incomingPrUrls?: ReadonlyArray<string>;
    readonly modelSelection?: { readonly instanceId: string; readonly model: string } | null;
    readonly worktreePath?: string | null;
    readonly baseBranchLabel?: string | null;
    readonly local?: boolean;
    readonly workspaceStatus?: "preparing" | "failed" | undefined;
    /** Skip GitHub repo slug enrichment on latency-sensitive bootstrap paths. */
    readonly skipChannelRepoLookup?: boolean;
    readonly extraLines?: ReadonlyArray<string | null | undefined>;
    readonly titleLine?: string | null;
  }) {
    const links = yield* ThreadLinkStore;
    const existing = yield* links.getByDiscordThreadId(input.discordThreadId);

    const bareKeyProjects = yield* bareKeyProjectsForDiscordLink(existing?.projectId);
    let jiraIssueKeys = jiraIssueKeysAfterExcludingSentryFalsePositives(
      existing?.jiraIssueKeys,
      input.incomingJiraKeys ?? [],
      input.dropJiraIssueKeys ?? [],
      bareKeyProjects,
    );
    const existingJira = existing?.jiraIssueKeys ?? [];
    const jiraUnchanged =
      jiraIssueKeys.length === existingJira.length &&
      jiraIssueKeys.every((key, index) => key === existingJira[index]);
    if (!jiraUnchanged) {
      const updated = yield* links.setJiraIssueKeys(input.discordThreadId, jiraIssueKeys);
      if (updated !== null) {
        jiraIssueKeys = updated.jiraIssueKeys ?? jiraIssueKeys;
      }
    }

    // Keys seen in Discord stay on the pin. They do not become work-item identity.
    // Server thread issue / pull request links (Jira webhook, agent, manual) attach them.

    let sentryIssueUrls = mergeSentryIssueUrls(
      existing?.sentryIssueUrls,
      input.incomingSentryIssueUrls ?? [],
    );
    if ((input.incomingSentryIssueUrls?.length ?? 0) > 0) {
      const updated = yield* links.appendSentryIssueUrls(
        input.discordThreadId,
        input.incomingSentryIssueUrls ?? [],
      );
      if (updated !== null) {
        sentryIssueUrls = updated.sentryIssueUrls ?? sentryIssueUrls;
      }
    }

    let prUrls = mergePullRequestUrls(existing?.prUrls, input.incomingPrUrls ?? []);
    if ((input.incomingPrUrls?.length ?? 0) > 0) {
      const updated = yield* links.appendPrUrls(input.discordThreadId, input.incomingPrUrls ?? []);
      if (updated !== null) {
        prUrls = updated.prUrls ?? prUrls;
      }
    }

    // Hardcode Discord PR attribution (thread starter + title) — no agent prompt.
    // Only runs for *incoming* PR URLs this call (pin refresh with empty incoming is a no-op).
    // ensureDiscordPrAttributionFooters is idempotent if the footer is already present.
    // Also appends T3 thread link: configured private URL for private repos, explicit public URL otherwise.
    yield* ensureAttributionFootersForIncomingPrs({
      discordThreadId: input.discordThreadId,
      link: existing,
      incomingPrUrls: input.incomingPrUrls ?? [],
      webUiBaseUrl: input.botConfig.webUiBaseUrl,
      publicWebUiBaseUrl: input.botConfig.publicWebUiBaseUrl,
    });

    const nextModelLine =
      input.modelSelection === null || input.modelSelection === undefined
        ? null
        : formatModelSelectionLine(input.modelSelection);
    const modelHistory = applyModelHistoryUpdate(modelHistoryFromLink(existing), nextModelLine);
    if (
      modelHistory.initialModelLine !== (existing?.initialModelLine ?? null) ||
      modelHistory.currentModelLine !== (existing?.currentModelLine ?? null) ||
      modelHistory.modelSinceAt !== (existing?.modelSinceAt ?? null)
    ) {
      yield* links.setModelHistory(input.discordThreadId, modelHistory);
    }

    const channelGithubRepoSlug =
      input.skipChannelRepoLookup === true
        ? null
        : yield* resolveChannelGithubRepoSlug({
            worktreePath: input.worktreePath,
            projectId: existing?.projectId,
          });

    const content = renderThreadInfoPin(
      buildThreadInfoRenderInput({
        modelSelection: input.modelSelection,
        modelHistory,
        worktreePath: input.worktreePath,
        baseBranchLabel: input.baseBranchLabel,
        local: input.local,
        workspaceStatus: input.workspaceStatus,
        webLink: t3WebThreadUrl(input.botConfig.webUiBaseUrl, input.t3ThreadId),
        extraLines: input.extraLines,
        titleLine: input.titleLine,
        sentryIssueUrls,
        jiraIssueKeys,
        jiraBrowseBaseUrl: input.botConfig.jiraBrowseBaseUrl,
        prUrls,
        channelGithubRepoSlug,
      }),
    );

    // After setModelHistory the stored info message id is still on `existing`.
    const latest = yield* links.getByDiscordThreadId(input.discordThreadId);
    const pin = yield* ensureThreadInfoPin({
      channelId: input.discordThreadId,
      content,
      existingMessageId: latest?.infoDiscordMessageId ?? existing?.infoDiscordMessageId ?? null,
    });

    if ((latest?.infoDiscordMessageId ?? existing?.infoDiscordMessageId) !== pin.messageId) {
      yield* links.setInfoDiscordMessageId(input.discordThreadId, pin.messageId);
    }

    return {
      channelId: pin.channelId,
      messageId: pin.messageId,
      jiraIssueKeys,
      sentryIssueUrls,
      prUrls,
    } satisfies ThreadInfoPinMessageRef;
  },
);

const BACKFILL_MESSAGE_PAGES = 5;
const BACKFILL_PAGE_SIZE = 100;
const BACKFILL_CONCURRENCY = 2;

/**
 * On bot start: scan linked Discord threads for Jira keys and PR URLs
 * (chronological first-seen), rewrite the thread-info message, and ensure it is pinned.
 */
export const backfillThreadInfoPins = Effect.fn("ThreadInfoPin.backfillThreadInfoPins")(function* (
  botConfig: DiscordBotConfig,
) {
  const links = yield* ThreadLinkStore;
  const t3 = yield* T3Session;

  const all = yield* links.list();
  const active = all
    .filter((link) => link.status === "active")
    .toSorted((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  // Tombstoned rows can still hold pin keys that were imported as join identity.
  // Classify those too so a bot-only key cannot keep linking after the Discord
  // row is no longer active.
  const classify = all
    .filter((link) => linkNeedsJiraRoleScan(link))
    .toSorted((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  // Already-split tombstones are not fetched again. Their backfill keys still
  // participate in the cross-link pass so a sibling thread cannot confirm them.
  const alreadySplitIdle = all.filter(
    (link) => link.status !== "active" && link.linkedJiraIssueKeys !== undefined,
  );

  yield* Effect.logInfo("Thread info pin backfill starting", {
    activeLinks: active.length,
    classifyLinks: classify.length,
    alreadySplitIdle: alreadySplitIdle.length,
    jiraBrowseBaseUrl: botConfig.jiraBrowseBaseUrl ?? "(unset)",
  });

  let updated = 0;
  let failed = 0;
  let skipped = 0;

  const classified: Array<{
    readonly link: ThreadLink;
    readonly pinKeys: ReadonlyArray<string>;
    readonly linkedKeys: ReadonlyArray<string>;
    readonly backfillKeys: ReadonlyArray<string>;
    readonly botOnlyKeys: ReadonlyArray<string>;
    readonly explicitLinkedKeys: ReadonlyArray<string> | undefined;
    readonly sentryMaskedFromHistory: ReadonlyArray<string>;
    readonly sentryUrlsFromHistory: ReadonlyArray<string>;
    readonly prUrlsFromHistory: ReadonlyArray<string>;
    readonly discoveredInfoMessageId: string | null;
  }> = [];

  yield* Effect.forEach(
    classify,
    (link) =>
      Effect.gen(function* () {
        const result = yield* classifyThreadJiraKeys(link).pipe(Effect.result);

        if (result._tag === "Failure") {
          failed += 1;
          yield* Effect.logWarning("Thread info pin backfill failed", {
            discordThreadId: link.discordThreadId,
            t3ThreadId: link.t3ThreadId,
            error: String(result.failure),
          });
          return;
        }
        if (result.success === null) {
          skipped += 1;
          return;
        }
        classified.push(result.success);
      }),
    { concurrency: BACKFILL_CONCURRENCY },
  );

  const linkedAfterCrossLink = new Map(
    excludeBotOnlyKeysAcrossLinks([
      ...classified.map((row) => ({
        t3ThreadId: row.link.t3ThreadId,
        botOnlyKeys: mergeJiraIssueKeys(row.botOnlyKeys, row.link.backfillJiraIssueKeys),
        linkedKeys: row.linkedKeys,
        explicitLinkedKeys: row.explicitLinkedKeys,
        discordThreadId: row.link.discordThreadId,
      })),
      ...alreadySplitIdle.map((link) => ({
        t3ThreadId: link.t3ThreadId,
        botOnlyKeys: mergeJiraIssueKeys([], link.backfillJiraIssueKeys),
        linkedKeys: link.linkedJiraIssueKeys ?? [],
        explicitLinkedKeys: link.linkedJiraIssueKeys,
        discordThreadId: link.discordThreadId,
      })),
    ]).map((row) => [row.discordThreadId, row.linkedKeys]),
  );

  for (const row of classified) {
    const linkedKeys = linkedAfterCrossLink.get(row.link.discordThreadId) ?? row.linkedKeys;
    const backfillKeys = mergeJiraIssueKeys(row.backfillKeys, row.botOnlyKeys).filter(
      (key) => !linkedKeys.includes(key),
    );
    yield* links.setJiraKeyRoles(row.link.discordThreadId, {
      jiraIssueKeys: row.pinKeys,
      linkedJiraIssueKeys: linkedKeys,
      backfillJiraIssueKeys: backfillKeys,
      linkedKeysAtStart: row.explicitLinkedKeys,
    });
    if (row.link.status !== "active") {
      updated += 1;
      continue;
    }
    if (
      row.discoveredInfoMessageId !== null &&
      row.discoveredInfoMessageId !== row.link.infoDiscordMessageId
    ) {
      yield* links.setInfoDiscordMessageId(row.link.discordThreadId, row.discoveredInfoMessageId);
    }
    yield* links.setSentryIssueUrls(
      row.link.discordThreadId,
      mergeSentryIssueUrls(row.link.sentryIssueUrls, row.sentryUrlsFromHistory),
    );
    yield* links.setPrUrls(
      row.link.discordThreadId,
      mergePullRequestUrls(row.link.prUrls, row.prUrlsFromHistory),
    );
    const shell = yield* t3.getThreadShell(row.link.t3ThreadId as ThreadId);
    yield* upsertThreadInfoPin({
      discordThreadId: row.link.discordThreadId,
      t3ThreadId: row.link.t3ThreadId,
      botConfig,
      incomingJiraKeys: [],
      dropJiraIssueKeys: row.sentryMaskedFromHistory,
      incomingSentryIssueUrls: [],
      incomingPrUrls: [],
      modelSelection: shell?.modelSelection ?? null,
      worktreePath: shell?.worktreePath ?? null,
      local: shell?.worktreePath === null,
    });
    updated += 1;
  }

  yield* Effect.logInfo("Thread info pin backfill finished", {
    considered: classify.length,
    updated,
    skipped,
    failed,
  });
});

const classifyThreadJiraKeys = Effect.fn("ThreadInfoPin.classifyThreadJiraKeys")(function* (
  link: ThreadLink,
) {
  const rest = yield* DiscordREST;

  const channelOk = yield* rest.getChannel(link.discordThreadId).pipe(
    Effect.as(true as const),
    Effect.orElseSucceed(() => false as const),
  );
  if (!channelOk) return null;

  const history = yield* fetchChannelMessagesOldestFirst(link.discordThreadId);

  const bareKeyProjects = yield* bareKeyProjectsForDiscordLink(link.projectId);
  const extractProjects = bareKeyProjects ?? [];
  const humanKeys: string[] = [];
  const botKeys: string[] = [];
  const sentryMaskedFromHistory: string[] = [];
  const sentryUrlsFromHistory: string[] = [];
  const prUrlsFromHistory: string[] = [];
  let discoveredInfoMessageId: string | null = link.infoDiscordMessageId ?? null;

  for (const message of history) {
    if (isThreadInfoPinContent(message.content)) {
      if (discoveredInfoMessageId === null) discoveredInfoMessageId = message.id;
      // Do not re-parse our own pin — it can echo previously misclassified Jira keys.
      continue;
    }
    const keys = extractJiraIssueKeysFromDiscordMessage(message, extractProjects);
    const bucket = message.author?.bot === true ? botKeys : humanKeys;
    for (const key of keys) bucket.push(key);
    for (const key of jiraIssueKeysMaskedBySentryContext(message, extractProjects)) {
      sentryMaskedFromHistory.push(key);
    }
    for (const url of extractSentryIssueUrlsFromDiscordMessage(message)) {
      sentryUrlsFromHistory.push(url);
    }
    const prUrls = extractPullRequestUrlsFromDiscordMessage(message);
    for (const url of prUrls) prUrlsFromHistory.push(url);
  }

  const split = splitJiraKeysForPinAndLink({
    existingPinKeys: link.jiraIssueKeys,
    existingLinkedKeys: link.linkedJiraIssueKeys,
    existingBackfillKeys: link.backfillJiraIssueKeys,
    humanKeys,
    botKeys,
    maskedKeys: sentryMaskedFromHistory,
  });
  // Keep the sentry false-positive filter used by the pin, including keys that
  // were already stored and are only masked inside a Sentry message.
  const pinKeys = jiraIssueKeysAfterExcludingSentryFalsePositives(
    split.pinKeys,
    [],
    sentryMaskedFromHistory,
    bareKeyProjects,
  );

  return {
    link,
    pinKeys,
    linkedKeys: split.linkedKeys,
    backfillKeys: split.backfillKeys,
    botOnlyKeys: split.botOnlyKeys,
    explicitLinkedKeys: link.linkedJiraIssueKeys,
    sentryMaskedFromHistory,
    sentryUrlsFromHistory,
    prUrlsFromHistory,
    discoveredInfoMessageId,
  };
});

const fetchChannelMessagesOldestFirst = Effect.fn("ThreadInfoPin.fetchChannelMessagesOldestFirst")(
  function* (channelId: string) {
    const rest = yield* DiscordREST;
    const newestFirst: DiscordMessageSummary[] = [];
    let before: string | undefined;

    for (let page = 0; page < BACKFILL_MESSAGE_PAGES; page += 1) {
      const batch = (yield* rest
        .listMessages(channelId, {
          limit: BACKFILL_PAGE_SIZE,
          ...(before === undefined ? {} : { before }),
        })
        .pipe(
          Effect.orElseSucceed((): ReadonlyArray<DiscordMessageSummary> => []),
        )) as ReadonlyArray<DiscordMessageSummary>;

      if (batch.length === 0) break;
      newestFirst.push(...batch);
      before = batch[batch.length - 1]?.id;
      if (batch.length < BACKFILL_PAGE_SIZE) break;
    }

    // Discord returns newest-first; reverse for chronological first-seen key order.
    return newestFirst.toReversed();
  },
);
