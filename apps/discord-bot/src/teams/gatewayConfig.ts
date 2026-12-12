// oxlint-disable effecttsgo/node-builtin-import -- uses Node built-ins at the process boundary; parses and writes untyped JSON payloads directly
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import { TeamsFileDestination, validateTeamsFileDestination } from "./channelFiles.ts";
import { validateTeamsDescriptionPolicy } from "./channelDescription.ts";
import { groupChatWorkspaceTarget } from "./groupChats.ts";

const GatewayGroupChatRule = Schema.Struct({
  conversationId: Schema.optional(Schema.String),
  titleIncludes: Schema.optional(Schema.String),
  projectShortName: Schema.String,
  mirrorTenantId: Schema.optional(Schema.String),
  mirrorTeamId: Schema.optional(Schema.String),
  mirrorChannelId: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  discordChannelId: Schema.optional(Schema.String),
  passive: Schema.optional(Schema.Boolean),
});
const Workspace = Schema.Struct({
  enabled: Schema.Boolean,
  webOrigin: Schema.String,
  publicWebOrigin: Schema.optional(Schema.String),
  t3HttpBaseUrl: Schema.optional(Schema.String),
  credentialFile: Schema.optional(Schema.String),
  dataDir: Schema.optional(Schema.String),
  projectAliasesPath: Schema.optional(Schema.String),
  identityMapPath: Schema.optional(Schema.String),
  defaultBaseBranch: Schema.optional(Schema.String),
  defaultInstanceId: Schema.optional(Schema.String),
  defaultModel: Schema.optional(Schema.String),
  scannerGroupChats: Schema.optional(Schema.Boolean),
  scannerMirrorTenantId: Schema.optional(Schema.String),
  scannerMirrorTeamId: Schema.optional(Schema.String),
  scannerMirrorChannelId: Schema.optional(Schema.String),
  scannerDiscordChannelId: Schema.optional(Schema.String),
  groupChats: Schema.optional(Schema.Array(GatewayGroupChatRule)),
});
const Binding = Schema.Struct({
  id: Schema.String,
  installationId: Schema.optional(Schema.String),
  enabled: Schema.Boolean,
  workspace: Schema.String,
  scope: Schema.Literal("channel"),
  tenantId: Schema.String,
  teamId: Schema.String,
  teamConversationId: Schema.optional(Schema.String),
  channelId: Schema.String,
  allowedActorIds: Schema.Array(Schema.String),
  projectShortName: Schema.optional(Schema.String),
  projectId: Schema.optional(Schema.String),
  fileDestination: Schema.optional(TeamsFileDestination),
  includeProgressHistory: Schema.optional(Schema.Boolean),
  useChannelDescription: Schema.optional(Schema.Boolean),
  descriptionProjectShortNames: Schema.optional(Schema.Array(Schema.String)),
});
const GatewayConfig = Schema.Struct({
  version: Schema.Literal(1),
  enabled: Schema.Boolean,
  identity: Schema.Struct({ entraClientId: Schema.String, homeTenantId: Schema.String }),
  ingress: Schema.Struct({ dispatcherListen: Schema.String }),
  workspaces: Schema.Record(Schema.String, Workspace),
  discord: Schema.optional(
    Schema.Struct({
      tokenFile: Schema.String,
      alertsChannelId: Schema.String,
    }),
  ),
  bindings: Schema.Array(Binding),
  // Top level on purpose: the policy rejects intake when identity or a workspace changes.
  graphNotifications: Schema.optional(Schema.Struct({ publicBaseUrl: Schema.String })),
  messageIntake: Schema.Struct({
    ambient: Schema.Literal("context-only"),
    ambientActorPolicy: Schema.Literal("authorized-actors-only"),
    ambientCanExecute: Schema.Literal(false),
    contextTrust: Schema.Literal("untrusted-quoted-content"),
    trigger: Schema.Literal("explicit-mention-authorized-actor"),
    dropUnmappedBeforeStorage: Schema.Literal(true),
    maxContextMessages: Schema.Number,
    contextTtlSeconds: Schema.Number,
  }),
});
// v2 owns workspace and authorization at the installed team boundary. The policy
// consumes resolved bindings so existing delivery, revocation and lease checks
// inherit the installation on every configuration reload.
const TeamInstallation = Schema.Struct({
  id: Schema.String,
  enabled: Schema.Boolean,
  workspace: Schema.String,
  tenantId: Schema.String,
  teamId: Schema.String,
  teamConversationId: Schema.optional(Schema.String),
  allowedActorIds: Schema.Array(Schema.String),
});
const InstalledChannel = Schema.Struct({
  id: Schema.String,
  enabled: Schema.Boolean,
  installationId: Schema.String,
  scope: Schema.Literal("channel"),
  channelId: Schema.String,
  projectShortName: Schema.optional(Schema.String),
  projectId: Schema.optional(Schema.String),
  fileDestination: Schema.optional(TeamsFileDestination),
  includeProgressHistory: Schema.optional(Schema.Boolean),
  useChannelDescription: Schema.optional(Schema.Boolean),
  descriptionProjectShortNames: Schema.optional(Schema.Array(Schema.String)),
  // Refuse shadow authorization/location fields instead of silently ignoring them.
  workspace: Schema.optional(Schema.Never),
  tenantId: Schema.optional(Schema.Never),
  teamId: Schema.optional(Schema.Never),
  teamConversationId: Schema.optional(Schema.Never),
  allowedActorIds: Schema.optional(Schema.Never),
});
const InstalledGatewayConfig = Schema.Struct({
  ...GatewayConfig.fields,
  version: Schema.Literal(2),
  teamInstallations: Schema.Array(TeamInstallation),
  bindings: Schema.Array(InstalledChannel),
});
const InputGatewayConfig = Schema.Union([GatewayConfig, InstalledGatewayConfig]);

export type TeamsGatewayConfig = typeof GatewayConfig.Type;
export type TeamsGatewayBinding = typeof Binding.Type;
export type TeamsGatewayWorkspace = typeof Workspace.Type;

export const GRAPH_NOTIFICATIONS_PATH = "/api/graph/notifications";

/** Graph change notification callback, or null when the feature is off. */
export function graphNotificationUrl(config: TeamsGatewayConfig): string | null {
  const base = config.graphNotifications?.publicBaseUrl;
  return base === undefined ? null : base.replace(/\/+$/u, "") + GRAPH_NOTIFICATIONS_PATH;
}
export const isUuid = (value: string) =>
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(value);

const decodeGatewayConfig = Schema.decodeUnknownSync(InputGatewayConfig);

export function parseGatewayConfig(value: unknown): TeamsGatewayConfig {
  const input = decodeGatewayConfig(value);
  let config: TeamsGatewayConfig;
  if (input.version === 2) {
    const installations = new Map<string, typeof TeamInstallation.Type>();
    const teams = new Set<string>();
    const conversations = new Set<string>();
    for (const installation of input.teamInstallations) {
      const key = JSON.stringify([
        installation.tenantId.toLowerCase(),
        installation.teamId.toLowerCase(),
      ]);
      if (!installation.id.trim() || installations.has(installation.id))
        throw new Error("Duplicate or empty team installation ID");
      if (teams.has(key)) throw new Error("Ambiguous Teams team installation");
      const conversation =
        installation.teamConversationId === undefined
          ? undefined
          : JSON.stringify([installation.tenantId.toLowerCase(), installation.teamConversationId]);
      if (conversation !== undefined && conversations.has(conversation))
        throw new Error("Ambiguous Teams team conversation");
      if (
        installation.enabled &&
        (!input.workspaces[installation.workspace]?.enabled ||
          !isUuid(installation.tenantId) ||
          !isUuid(installation.teamId) ||
          (installation.teamConversationId !== undefined &&
            !/^19:[^\s*]+@thread\.(?:tacv2|skype)$/u.test(installation.teamConversationId)) ||
          installation.allowedActorIds.length === 0 ||
          installation.allowedActorIds.some((actor) => !isUuid(actor)))
      )
        throw new Error("Enabled team installations require exact workspace and actor mappings");
      installations.set(installation.id, installation);
      teams.add(key);
      if (conversation !== undefined) conversations.add(conversation);
    }
    config = {
      ...input,
      version: 1,
      bindings: input.bindings.map((route) => {
        const installation = installations.get(route.installationId);
        if (installation === undefined) throw new Error("Unknown team installation reference");
        return {
          ...route,
          enabled: route.enabled && installation.enabled,
          workspace: installation.workspace,
          tenantId: installation.tenantId.toLowerCase(),
          teamId: installation.teamId.toLowerCase(),
          ...(installation.teamConversationId === undefined
            ? {}
            : { teamConversationId: installation.teamConversationId }),
          allowedActorIds: installation.allowedActorIds,
        };
      }),
    };
  } else {
    config = input;
  }
  if (
    !config.enabled ||
    !isUuid(config.identity.entraClientId) ||
    !isUuid(config.identity.homeTenantId)
  ) {
    throw new Error("Gateway requires an enabled configuration and explicit bot identity");
  }
  const port = /^127\.0\.0\.1:(\d+)$/u.exec(config.ingress.dispatcherListen)?.[1];
  if (port === undefined || Number(port) < 1024 || Number(port) > 65535) {
    throw new Error("Gateway dispatcher must use a loopback port between 1024 and 65535");
  }
  const intake = config.messageIntake;
  if (
    !Number.isInteger(intake.maxContextMessages) ||
    intake.maxContextMessages < 1 ||
    intake.maxContextMessages > 200 ||
    !Number.isInteger(intake.contextTtlSeconds) ||
    intake.contextTtlSeconds < 60 ||
    intake.contextTtlSeconds > 86400
  ) {
    throw new Error("Context must have bounded count and expiry");
  }
  const directories = new Set<string>();
  const origins = new Set<string>();
  for (const workspace of Object.values(config.workspaces)) {
    if (!workspace.enabled) continue;
    const origin = new URL(workspace.t3HttpBaseUrl ?? "");
    const web = new URL(workspace.webOrigin);
    const publicWeb = new URL(workspace.publicWebOrigin ?? workspace.webOrigin);
    if (
      origin.protocol !== "https:" ||
      origin.username ||
      origin.password ||
      origin.search ||
      origin.hash ||
      origin.pathname !== "/" ||
      web.protocol !== "https:" ||
      web.username ||
      web.password ||
      web.search ||
      web.hash ||
      web.pathname !== "/" ||
      publicWeb.protocol !== "https:" ||
      publicWeb.username ||
      publicWeb.password ||
      publicWeb.search ||
      publicWeb.hash ||
      publicWeb.pathname !== "/"
    ) {
      throw new Error("Workspaces require fixed HTTPS origins without embedded credentials");
    }
    for (const field of [
      "credentialFile",
      "dataDir",
      "projectAliasesPath",
      "identityMapPath",
    ] as const) {
      if (!workspace[field] || !NodePath.isAbsolute(workspace[field]))
        throw new Error("Workspace requires absolute " + field);
    }
    const directory = NodePath.resolve(workspace.dataDir!);
    if (directories.has(directory) || origins.has(origin.origin))
      throw new Error("Workspaces must not share T3 origins or state directories");
    for (const other of directories) {
      if (directory.startsWith(other + NodePath.sep) || other.startsWith(directory + NodePath.sep))
        throw new Error("Workspace state directories must not overlap");
    }
    directories.add(directory);
    origins.add(origin.origin);
  }
  const scopes = new Set<string>();
  const ids = new Set<string>();
  for (const binding of config.bindings) {
    validateTeamsDescriptionPolicy(binding);
    if (binding.fileDestination) validateTeamsFileDestination(binding.fileDestination);
    if (ids.has(binding.id)) throw new Error("Duplicate binding ID");
    ids.add(binding.id);
    if (!binding.enabled) continue;
    const key = JSON.stringify([binding.tenantId, binding.teamId, binding.channelId]);
    if (scopes.has(key)) throw new Error("Ambiguous Teams channel binding");
    scopes.add(key);
    if (
      !config.workspaces[binding.workspace]?.enabled ||
      !isUuid(binding.tenantId) ||
      !isUuid(binding.teamId) ||
      (binding.teamConversationId !== undefined &&
        !/^19:[^\s*]+@thread\.(?:tacv2|skype)$/u.test(binding.teamConversationId)) ||
      !binding.channelId ||
      binding.channelId.includes("*") ||
      !binding.projectShortName ||
      !isUuid(binding.projectId ?? "") ||
      binding.allowedActorIds.length === 0 ||
      binding.allowedActorIds.some((actor) => !isUuid(actor))
    ) {
      throw new Error("Enabled bindings require exact workspace, project and actor mappings");
    }
  }
  if (scopes.size === 0) throw new Error("Gateway requires at least one enabled channel binding");
  let groupChatRouting = false;
  let scannerWorkspaces = 0;
  for (const [id, workspace] of Object.entries(config.workspaces)) {
    const target = groupChatWorkspaceTarget(id, workspace);
    if (!workspace.enabled) continue;
    if (target.scannerGroupChats) scannerWorkspaces += 1;
    if (target.scannerGroupChats || target.rules.length > 0) groupChatRouting = true;
  }
  if (scannerWorkspaces > 1) {
    throw new Error("Only one workspace may enable scannerGroupChats");
  }
  if (config.discord !== undefined) {
    if (!NodePath.isAbsolute(config.discord.tokenFile)) {
      throw new Error("discord.tokenFile must be an absolute path");
    }
    if (!/^\d{15,22}$/u.test(config.discord.alertsChannelId)) {
      throw new Error("discord.alertsChannelId must be a Discord channel id");
    }
  } else if (groupChatRouting) {
    throw new Error("Group chat routing requires discord.tokenFile and discord.alertsChannelId");
  }
  if (config.graphNotifications !== undefined) {
    let base: URL | null;
    try {
      base = new URL(config.graphNotifications.publicBaseUrl);
    } catch {
      base = null;
    }
    if (
      base === null ||
      base.protocol !== "https:" ||
      base.username ||
      base.password ||
      base.search ||
      base.hash
    ) {
      throw new Error("graphNotifications.publicBaseUrl must be an HTTPS URL without credentials");
    }
  }
  return config;
}

export function readGatewayConfig(path: string): TeamsGatewayConfig {
  return parseGatewayConfig(JSON.parse(NodeFS.readFileSync(path, "utf8")));
}

/** Credentials are supplied by the host secret store, never by an activity or VM. */
export function readPrivateCredential(path: string): string {
  const stat = NodeFS.statSync(path);
  if ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.() || !stat.isFile()) {
    throw new Error("Gateway credential must be an owner-only regular file");
  }
  const value = NodeFS.readFileSync(path, "utf8").trim();
  if (!value) throw new Error("Gateway credential is empty");
  return value;
}
