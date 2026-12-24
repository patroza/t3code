import { DEFAULT_MODEL } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { resolveProviderModelSelection } from "@t3tools/shared/providerModelSelection";
import { jiraSiteHostFromUrl } from "./store/ServerWorkItemJoin.ts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export interface DiscordBotConfig {
  readonly discordToken: string | undefined;
  readonly t3HttpBaseUrl: string;
  readonly t3BootstrapCredential: string | undefined;
  readonly t3BearerToken: string | undefined;
  readonly t3DefaultInstanceId: string | undefined;
  readonly t3DefaultModel: string | undefined;
  /**
   * Explicit worktree base, the same kind of override as a mention's `--base`.
   * Discord leaves this unset. A Teams workspace may set it in gateway config.
   * Absent means the project's T3 workspace settings choose the checkout.
   */
  readonly t3DefaultBaseBranch?: string | undefined;
  readonly t3DefaultRuntimeMode: RuntimeMode;
  readonly dataDir: string;
  readonly webUiBaseUrl: string | undefined;
  readonly publicWebUiBaseUrl?: string | undefined;
  /** Bot-local shortName → workspaceRoot map (not on the T3 server). */
  readonly projectAliasesPath: string | undefined;
  /**
   * Optional Discord → GitHub/Jira identity map path for commit/PR co-authorship.
   * Staged like project aliases (e.g. /run/secrets/identity-map.yaml).
   */
  readonly identityMapPath: string | undefined;
  /**
   * Optional Honeycomb trace URL template for bootstrap prompts.
   * Placeholders: {traceId}, {environment}, {dataset}, {team}
   */
  readonly honeycombTraceUrlTemplate: string | undefined;
  /**
   * Discord channel id for guest ops alerts (load, mem, runaway MCP, long turns).
   * Unset → watchdog does not post.
   */
  readonly alertsChannelId: string | undefined;
  /**
   * Optional YAML/JSON rules file for per-process Discord alert ceilings.
   * Lets operators raise/lower RSS, CPU, and sustained-duration thresholds
   * for named guest processes without changing code.
   */
  readonly alertProcessRulesPath: string | undefined;
  /**
   * Path to t3code `state.sqlite` for long-turn detection (guest: /var/lib/t3/userdata/state.sqlite).
   */
  readonly stateSqlitePath: string;
  readonly browserEnabled: boolean;
  readonly browserProfile: string;
  readonly browserExecutablePath: string | undefined;
  readonly browserFfmpegPath: string;
  readonly browserAllowedOrigins: ReadonlyArray<string>;
  /**
   * Optional Jira site base for browse links on pinned thread-info messages
   * (e.g. `https://example.atlassian.net`).
   */
  readonly jiraBrowseBaseUrl: string | undefined;
  /**
   * Host of the Jira site server-side thread links carry, from the server's
   * `T3CODE_JIRA_SITE_URL` / `T3CODE_JIRA_URL` (or `JIRA_URL`), else the browse base.
   */
  readonly jiraSiteHost: string | undefined;
  /** Optional Microsoft Teams intake module (Graph channel polling → Discord/T3). */
  readonly teamsEnabled: boolean;
  readonly teamsTenantId: string | undefined;
  readonly teamsClientId: string | undefined;
  readonly teamsClientSecret: string | undefined;
  readonly teamsChannelsPath: string | undefined;
  readonly teamsPollIntervalSeconds: number;
  readonly teamsBotDisplayName: string | undefined;
  /** Run the native Teams SDK activity/message-extension endpoint. */
  readonly teamsNativeEnabled: boolean;
  readonly teamsPort: number;
  readonly teamsMessagingEndpoint: `/${string}`;
  /** Fallback alias for personal/group chats that do not map to a configured channel. */
  readonly teamsDefaultProjectShortName: string | undefined;
}

const RuntimeModeConfig = Schema.Literals([
  "full-access",
  "auto-accept-edits",
  "approval-required",
]);

/** Match T3 Code web defaults (Codex / GPT-5.4). */
const DEFAULT_BOT_INSTANCE_ID = "codex";
const DEFAULT_BOT_MODEL = DEFAULT_MODEL;

export const DiscordBotConfig: Effect.Effect<DiscordBotConfig, Config.ConfigError> = Effect.gen(
  function* () {
    const discordToken = yield* Config.Redacted("DISCORD_BOT_TOKEN").pipe(
      Config.option,
      Config.map((value) => (Option.isSome(value) ? Redacted.value(value.value) : undefined)),
    );
    const t3HttpBaseUrl = yield* Config.String("T3_HTTP_BASE_URL").pipe(
      Config.withDefault("http://127.0.0.1:3773"),
    );
    const t3BootstrapCredential = yield* Config.Redacted("T3_BOOTSTRAP_CREDENTIAL").pipe(
      Config.option,
      Config.map((value) => (Option.isSome(value) ? Redacted.value(value.value) : undefined)),
    );
    const t3BearerToken = yield* Config.Redacted("T3_BEARER_TOKEN").pipe(
      Config.option,
      Config.map((value) => (Option.isSome(value) ? Redacted.value(value.value) : undefined)),
    );
    // Align with T3 web default unless operator pins another instance/model.
    const t3DefaultInstanceId = yield* Config.String("T3_DEFAULT_INSTANCE_ID").pipe(
      Config.withDefault(DEFAULT_BOT_INSTANCE_ID),
    );
    const t3DefaultModel = yield* Config.String("T3_DEFAULT_MODEL").pipe(
      Config.withDefault(DEFAULT_BOT_MODEL),
    );
    const t3DefaultRuntimeMode = yield* Config.schema(
      RuntimeModeConfig,
      "T3_DEFAULT_RUNTIME_MODE",
    ).pipe(Config.withDefault("full-access" as const));
    const dataDir = yield* Config.String("T3_DISCORD_BOT_DATA_DIR").pipe(
      Config.withDefault("~/.t3/discord-bot"),
    );
    const webUiBaseUrl = yield* Config.String("T3_WEB_UI_BASE_URL").pipe(
      Config.option,
      Config.map(Option.getOrUndefined),
    );
    const publicWebUiBaseUrl = yield* Config.String("T3_WEB_UI_PUBLIC_BASE_URL").pipe(
      Config.option,
      Config.map(Option.getOrUndefined),
    );
    const projectAliasesPath = yield* Config.String("T3_PROJECT_ALIASES_PATH").pipe(
      Config.option,
      Config.map(Option.getOrUndefined),
    );
    const identityMapPath = yield* Config.String("T3_IDENTITY_MAP_PATH").pipe(
      Config.option,
      Config.map(Option.getOrUndefined),
    );
    const honeycombTraceUrlTemplate = yield* Config.String("T3_HONEYCOMB_TRACE_URL_TEMPLATE").pipe(
      Config.option,
      Config.map(Option.getOrUndefined),
    );
    const alertsChannelId = yield* Config.String("DISCORD_ALERTS_CHANNEL_ID").pipe(
      Config.option,
      Config.map(Option.getOrUndefined),
    );
    const alertProcessRulesPath = yield* Config.String("T3_DISCORD_ALERT_PROCESS_RULES_PATH").pipe(
      Config.option,
      Config.map(Option.getOrUndefined),
    );
    const stateSqlitePath = yield* Config.String("T3_STATE_SQLITE_PATH").pipe(
      Config.withDefault("/var/lib/t3/userdata/state.sqlite"),
    );
    const browserEnabled = yield* Config.Boolean("T3_DISCORD_BROWSER_ENABLED").pipe(
      Config.withDefault(false),
    );
    const browserProfile = yield* Config.String("T3_DISCORD_BROWSER_PROFILE").pipe(
      Config.withDefault("default"),
    );
    const browserExecutablePath = yield* Config.String("T3_DISCORD_BROWSER_EXECUTABLE_PATH").pipe(
      Config.option,
      Config.map(Option.getOrUndefined),
    );
    const browserFfmpegPath = yield* Config.String("T3_DISCORD_BROWSER_FFMPEG_PATH").pipe(
      Config.withDefault("ffmpeg"),
    );
    const browserAllowedOrigins = yield* Config.String("T3_DISCORD_BROWSER_ALLOWED_ORIGINS").pipe(
      Config.withDefault(""),
      Config.map((value) =>
        value
          .split(",")
          .map((origin) => origin.trim())
          .filter(Boolean),
      ),
    );
    const jiraBrowseBaseUrl = yield* Config.String("T3_JIRA_BROWSE_BASE_URL").pipe(
      Config.orElse(() => Config.String("JIRA_BROWSE_BASE_URL")),
      Config.option,
      Config.map((value) => {
        const raw = Option.getOrUndefined(value);
        if (raw === undefined) return undefined;
        const trimmed = raw.trim().replace(/\/+$/u, "");
        if (trimmed.length === 0) return undefined;
        const site = trimmed.match(/^(https?:\/\/[a-z0-9.-]+\.atlassian\.net)(?:\/.*)?$/iu);
        if (site?.[1] !== undefined) return site[1];
        if (/^https?:\/\//iu.test(trimmed) && !trimmed.includes("/ex/jira/")) return trimmed;
        return undefined;
      }),
    );
    const jiraSiteUrl = yield* Config.String("T3CODE_JIRA_SITE_URL").pipe(
      Config.orElse(() => Config.String("T3CODE_JIRA_URL")),
      Config.orElse(() => Config.String("JIRA_URL")),
      Config.option,
      Config.map(Option.getOrUndefined),
    );
    const jiraSiteHost = jiraSiteHostFromUrl(jiraSiteUrl) ?? jiraSiteHostFromUrl(jiraBrowseBaseUrl);
    const teamsEnabled = yield* Config.Boolean("TEAMS_ENABLED").pipe(Config.withDefault(false));
    const teamsTenantId = yield* Config.String("TEAMS_TENANT_ID").pipe(
      Config.option,
      Config.map(Option.getOrUndefined),
    );
    const teamsClientId = yield* Config.String("TEAMS_CLIENT_ID").pipe(
      Config.option,
      Config.map(Option.getOrUndefined),
    );
    const teamsClientSecret = yield* Config.Redacted("TEAMS_CLIENT_SECRET").pipe(
      Config.option,
      Config.map((value) => (Option.isSome(value) ? Redacted.value(value.value) : undefined)),
    );
    const teamsChannelsPath = yield* Config.String("TEAMS_CHANNELS_PATH").pipe(
      Config.option,
      Config.map(Option.getOrUndefined),
    );
    const teamsPollIntervalSeconds = yield* Config.Int("TEAMS_POLL_INTERVAL_SECONDS").pipe(
      Config.withDefault(60),
    );
    const teamsBotDisplayName = yield* Config.String("TEAMS_BOT_DISPLAY_NAME").pipe(
      Config.option,
      Config.map(Option.getOrUndefined),
    );
    const teamsNativeEnabled = yield* Config.Boolean("TEAMS_NATIVE_ENABLED").pipe(
      Config.withDefault(false),
    );
    const teamsPort = yield* Config.Int("TEAMS_PORT").pipe(Config.withDefault(3978));
    const teamsMessagingEndpoint = yield* Config.String("TEAMS_MESSAGING_ENDPOINT").pipe(
      Config.withDefault("/api/messages"),
      Config.map((value) => {
        const normalized = value.trim();
        return (normalized.startsWith("/") ? normalized : `/${normalized}`) as `/${string}`;
      }),
    );
    const teamsDefaultProjectShortName = yield* Config.String(
      "TEAMS_DEFAULT_PROJECT_SHORT_NAME",
    ).pipe(Config.option, Config.map(Option.getOrUndefined));

    return {
      discordToken,
      t3HttpBaseUrl,
      t3BootstrapCredential,
      t3BearerToken,
      t3DefaultInstanceId,
      t3DefaultModel,
      t3DefaultRuntimeMode,
      dataDir,
      webUiBaseUrl,
      publicWebUiBaseUrl,
      projectAliasesPath,
      identityMapPath,
      honeycombTraceUrlTemplate,
      alertsChannelId,
      alertProcessRulesPath,
      stateSqlitePath,
      browserEnabled,
      browserProfile,
      browserExecutablePath,
      browserFfmpegPath,
      browserAllowedOrigins,
      jiraBrowseBaseUrl,
      jiraSiteHost,
      teamsEnabled,
      teamsTenantId,
      teamsClientId,
      teamsClientSecret,
      teamsChannelsPath,
      teamsPollIntervalSeconds,
      teamsBotDisplayName,
      teamsNativeEnabled,
      teamsPort,
      teamsMessagingEndpoint,
      teamsDefaultProjectShortName,
    } satisfies DiscordBotConfig;
  },
);

/** Explicit mention wins; aliases normalize, model-only picks a cataloging provider, and unknown models error.
 * Then use environment defaults, available project defaults, and the first enabled provider; sticky wins if it catalogs.
 * Default to Codex because Grok previously failed to decode large Discord bootstrap prompts.
 */
export function preferredModelSelection(input: {
  readonly config: DiscordBotConfig;
  readonly providers: Parameters<typeof resolveProviderModelSelection>[0]["providers"];
  readonly projectDefault?: ModelSelection | null;
  readonly stickyModelSelection?: ModelSelection | null;
  readonly overrideInstanceId?: string;
  readonly overrideModel?: string;
}): ModelSelection | null {
  // Provider discovery can still be warming up after a server restart. Never
  // persist the shared resolver's offline fallback as a real bot thread model.
  if (
    !input.providers.some(
      (provider) => provider.enabled && provider.installed && provider.models.length > 0,
    )
  ) {
    return null;
  }
  const fallbackSelection = {
    instanceId: DEFAULT_BOT_INSTANCE_ID as ProviderInstanceId,
    model: DEFAULT_BOT_MODEL,
  };
  const preferredSelection = input.stickyModelSelection ??
    input.projectDefault ?? {
      instanceId: (input.config.t3DefaultInstanceId ??
        DEFAULT_BOT_INSTANCE_ID) as ProviderInstanceId,
      model: input.config.t3DefaultModel ?? DEFAULT_BOT_MODEL,
    };
  if (input.overrideModel !== undefined) {
    return resolveProviderModelSelection({
      providers: input.providers,
      ...(input.projectDefault === undefined ? {} : { projectDefault: input.projectDefault }),
      preferredSelection,
      fallbackSelection,
      ...(input.overrideInstanceId === undefined
        ? {}
        : { overrideInstanceId: input.overrideInstanceId }),
      overrideModel: input.overrideModel,
      rejectUnknownOverride: true,
    });
  }
  return resolveProviderModelSelection({
    providers: input.providers,
    ...(input.projectDefault === undefined ? {} : { projectDefault: input.projectDefault }),
    preferredSelection,
    fallbackSelection,
    ...(input.overrideInstanceId === undefined
      ? {}
      : { overrideInstanceId: input.overrideInstanceId }),
  });
}
