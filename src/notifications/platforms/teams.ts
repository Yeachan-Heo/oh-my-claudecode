/**
 * Microsoft Teams adapter. Inbound: Bot Framework activities POSTed to /teams-webhook on OMC_TEAMS_HOST:OMC_TEAMS_PORT
 * (default 127.0.0.1:8650). An activity is accepted only with a Bot Framework token for OMC_TEAMS_APP_ID whose serviceurl
 * claim is the activity's serviceUrl. Outbound: activities posted to the conversation's service URL with a
 * client-credentials token of the tenant OMC_TEAMS_TENANT_ID. Settings: OMC_TEAMS_APP_ID, OMC_TEAMS_APP_PASSWORD,
 * OMC_TEAMS_TENANT_ID, OMC_TEAMS_HOME_CHANNEL (conversation id for notifications), OMC_TEAMS_HOST, OMC_TEAMS_PORT.
 * A conversation reference (service URL, conversation id, last activity id) is kept in a local file when a message
 * arrives, so a notification can be sent to that conversation. Group messages count only when the bot is mentioned.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import { getGlobalOmcStatePath } from "../../utils/paths.js";
import { BOT_FRAMEWORK_KEYS_URL, BotKeys, verifyBotToken } from "./teams-auth.js";
import { serveWebhookUntil, type WebhookRoute } from "./webhook-channel.js";
import type { PlatformAdapter } from "./registry.js";

export const TEAMS_PATH = "/teams-webhook";
/** Bot Framework accepts about 28 KB of text per activity; longer text is sent as several activities. */
export const TEAMS_MAX_TEXT_CHARS = 28000;
const DEFAULT_PORT = 8650;
const DEFAULT_HOST = "127.0.0.1";
const REQUEST_TIMEOUT_MS = 10_000;
const TOKEN_MARGIN_S = 300;

export interface TeamsSettings {
  appId?: string;
  appPassword?: string;
  tenantId?: string;
  homeChannel?: string;
  host: string;
  port: number;
}

export function teamsSettings(env: NodeJS.ProcessEnv = process.env): TeamsSettings {
  const port = env.OMC_TEAMS_PORT?.trim();
  return {
    appId: env.OMC_TEAMS_APP_ID?.trim() || undefined,
    appPassword: env.OMC_TEAMS_APP_PASSWORD?.trim() || undefined,
    tenantId: env.OMC_TEAMS_TENANT_ID?.trim() || undefined,
    homeChannel: env.OMC_TEAMS_HOME_CHANNEL?.trim() || undefined,
    host: env.OMC_TEAMS_HOST?.trim() || DEFAULT_HOST,
    port: port ? Number(port) : DEFAULT_PORT,
  };
}

export interface TeamsReference {
  serviceUrl: string;
  /** The conversation id as the platform reports it; a channel id may carry a thread suffix. */
  conversationId: string;
  activityId: string;
}

/** Conversation references by canonical conversation id. Written with owner-only permissions. */
export class TeamsReferenceStore {
  constructor(private readonly file: string) {}

  get(chat: string): TeamsReference | undefined {
    return this.read()[chat];
  }

  remember(chat: string, reference: TeamsReference): void {
    const all = this.read();
    all[chat] = reference;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileSync(this.file, JSON.stringify(all), { mode: 0o600 });
  }

  private read(): Record<string, TeamsReference> {
    if (!existsSync(this.file)) return {};
    try {
      return JSON.parse(readFileSync(this.file, "utf-8")) as Record<string, TeamsReference>;
    } catch {
      return {};
    }
  }
}

export function teamsReferenceStore(): TeamsReferenceStore {
  return new TeamsReferenceStore(getGlobalOmcStatePath("notify", "teams-references.json"));
}

/** The fields of a Bot Framework activity that the adapter reads. Every field is checked before use. */
export interface TeamsActivity {
  type?: unknown;
  id?: unknown;
  text?: unknown;
  serviceUrl?: unknown;
  from?: { id?: unknown; aadObjectId?: unknown; name?: unknown };
  recipient?: { id?: unknown };
  conversation?: { id?: unknown; conversationType?: unknown; tenantId?: unknown };
  channelData?: { tenant?: { id?: unknown } };
  entities?: Array<{ type?: unknown; mentioned?: { id?: unknown } }>;
}

function requireString(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "") throw new Error(`activity has no ${what}`);
  return value;
}

/**
 * The inbound message of one verified activity, or null when the activity is not for the bot (other types, the bot's
 * own messages, group messages without a mention, messages without text). Throws when the activity is malformed or
 * belongs to another tenant.
 */
export function normalizeTeamsActivity(
  activity: TeamsActivity,
  tenantId: string,
): { message: InboundMessage; reference: TeamsReference } | null {
  if (activity.type !== "message") return null;
  const tenant = activity.channelData?.tenant?.id ?? activity.conversation?.tenantId;
  if (tenant !== tenantId) throw new Error("activity belongs to another tenant");
  const fromId = requireString(activity.from?.id, "sender id");
  const recipientId = requireString(activity.recipient?.id, "recipient id");
  if (fromId === recipientId) return null;
  const conversationId = requireString(activity.conversation?.id, "conversation id");
  const serviceUrl = requireString(activity.serviceUrl, "service url");
  const activityId = requireString(activity.id, "activity id");
  const type = activity.conversation?.conversationType;
  if (type === "groupChat" || type === "channel") {
    const mentioned = (activity.entities ?? []).some(
      (entity) => entity.type === "mention" && entity.mentioned?.id === recipientId,
    );
    if (!mentioned) return null;
  }
  const text = typeof activity.text === "string" ? activity.text.replace(/<at>[^<]*<\/at>/g, "").trim() : "";
  if (text === "") return null;
  const aadObjectId = typeof activity.from?.aadObjectId === "string" && activity.from.aadObjectId !== "" ? activity.from.aadObjectId : fromId;
  const chat = conversationId.split(";")[0];
  const sender = typeof activity.from?.name === "string" && activity.from.name !== "" ? activity.from.name : aadObjectId;
  return {
    message: { platform: "teams", chat, senderId: `${tenantId}:${aadObjectId}`, sender, messageId: activityId, text },
    reference: { serviceUrl, conversationId, activityId },
  };
}

export interface TeamsRouteOptions {
  appId: string;
  tenantId: string;
  keys: BotKeys;
  store: TeamsReferenceStore;
  now?: () => number;
}

/**
 * The webhook route. The token is verified before the activity is parsed, and its serviceurl claim must name the
 * activity's service URL. The conversation reference is stored before the message is handed on.
 */
export function teamsRoute(options: TeamsRouteOptions): WebhookRoute {
  const { appId, tenantId, keys, store, now } = options;
  return {
    path: TEAMS_PATH,
    async verify(headers, body) {
      const authorization = headers.authorization;
      if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) return false;
      try {
        const claims = await verifyBotToken(authorization.slice("Bearer ".length), { appId, tenantId, keys, now });
        const activity = JSON.parse(body) as TeamsActivity;
        return typeof claims.serviceurl === "string" && claims.serviceurl === activity.serviceUrl;
      } catch {
        return false;
      }
    },
    parse(body) {
      const inbound = normalizeTeamsActivity(JSON.parse(body) as TeamsActivity, tenantId);
      if (!inbound) return [];
      store.remember(inbound.message.chat, inbound.reference);
      return [inbound.message];
    },
  };
}

/** Client-credentials token of the bot, cached until shortly before it expires. The secret is sent only to the token endpoint. */
export class TeamsBotToken {
  private cached?: { value: string; expiresAt: number };

  constructor(
    private readonly appId: string,
    private readonly appPassword: string,
    private readonly tenantId: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async get(): Promise<string> {
    if (this.cached && this.now() < this.cached.expiresAt) return this.cached.value;
    const response = await this.fetchImpl(`https://login.microsoftonline.com/${this.tenantId}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.appId,
        client_secret: this.appPassword,
        scope: "https://api.botframework.com/.default",
      }).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Teams token request failed: HTTP ${response.status}`);
    const body = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== "string") throw new Error("Teams token response had no access_token");
    const lifetimeS = typeof body.expires_in === "number" ? body.expires_in : 3600;
    this.cached = { value: body.access_token, expiresAt: this.now() + (lifetimeS - TOKEN_MARGIN_S) * 1000 };
    return body.access_token;
  }
}

/** The full text is cut into parts of at most TEAMS_MAX_TEXT_CHARS characters, never inside a code point. */
export function splitForTeams(text: string): string[] {
  const characters = Array.from(text.trim());
  const parts: string[] = [];
  for (let i = 0; i < characters.length; i += TEAMS_MAX_TEXT_CHARS) {
    parts.push(characters.slice(i, i + TEAMS_MAX_TEXT_CHARS).join(""));
  }
  return parts;
}

async function postActivity(
  reference: TeamsReference,
  token: string,
  activity: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<number> {
  const url = `${reference.serviceUrl.replace(/\/+$/, "")}/v3/conversations/${encodeURIComponent(reference.conversationId)}/activities`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(activity),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return response.status;
}

function botTokenFor(settings: TeamsSettings, fetchImpl: typeof fetch): TeamsBotToken | null {
  if (!settings.appId || !settings.appPassword || !settings.tenantId) return null;
  return new TeamsBotToken(settings.appId, settings.appPassword, settings.tenantId, fetchImpl);
}

/** Sends the notification to the home conversation, one activity per part, each replying to the last inbound activity. */
export async function sendTeams(
  payload: NotificationPayload,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  store: TeamsReferenceStore = teamsReferenceStore(),
): Promise<NotificationResult> {
  const settings = teamsSettings(env);
  const token = botTokenFor(settings, fetchImpl);
  if (!token || !settings.homeChannel) {
    return {
      platform: "teams",
      success: false,
      error: "OMC_TEAMS_APP_ID, OMC_TEAMS_APP_PASSWORD, OMC_TEAMS_TENANT_ID and OMC_TEAMS_HOME_CHANNEL must be set",
    };
  }
  const reference = store.get(settings.homeChannel);
  if (!reference) {
    return { platform: "teams", success: false, error: "no Teams conversation reference yet: a message from the conversation is needed first" };
  }
  const parts = splitForTeams(payload.message);
  if (parts.length === 0) return { platform: "teams", success: false, error: "empty notification text" };
  try {
    const bearer = await token.get();
    for (const part of parts) {
      const status = await postActivity(reference, bearer, { type: "message", text: part, replyToId: reference.activityId }, fetchImpl);
      if (status < 200 || status > 299) {
        return { platform: "teams", success: false, error: `Teams send failed: HTTP ${status}` };
      }
    }
  } catch (error) {
    return { platform: "teams", success: false, error: `Teams send failed: ${String(error)}` };
  }
  return { platform: "teams", success: true };
}

/**
 * beforePrompt: a typing indicator goes to the conversation while the message is handled. It is best effort and never
 * drops the message.
 */
export async function teamsBeforePrompt(
  message: InboundMessage,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  store: TeamsReferenceStore = teamsReferenceStore(),
): Promise<boolean> {
  const token = botTokenFor(teamsSettings(env), fetchImpl);
  const reference = store.get(message.chat);
  if (token && reference) {
    try {
      await postActivity(reference, await token.get(), { type: "typing" }, fetchImpl);
    } catch {
      // A missing indicator is not a failed message.
    }
  }
  return true;
}

/** onPromptSettled: a message the session did not take gets a short notice in the same conversation. Best effort. */
export async function teamsPromptSettled(
  message: InboundMessage,
  handled: boolean,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  store: TeamsReferenceStore = teamsReferenceStore(),
): Promise<void> {
  if (handled) return;
  const token = botTokenFor(teamsSettings(env), fetchImpl);
  const reference = store.get(message.chat);
  if (!token || !reference) return;
  try {
    await postActivity(reference, await token.get(), { type: "message", text: "Your message could not be delivered to a session." }, fetchImpl);
  } catch {
    // The notice is best effort; the failure is not retried.
  }
}

export const teamsAdapter: PlatformAdapter = {
  id: "teams",
  durableInbound: true,
  beforePrompt: (message) => teamsBeforePrompt(message),
  onPromptSettled: (message, handled) => teamsPromptSettled(message, handled),
  send: (payload) => sendTeams(payload),
  async startInbound(onMessage, signal, log) {
    const settings = teamsSettings();
    if (!settings.appId || !settings.appPassword || !settings.tenantId) {
      log("ERROR: Teams listener not started: OMC_TEAMS_APP_ID, OMC_TEAMS_APP_PASSWORD and OMC_TEAMS_TENANT_ID are required");
      return;
    }
    // Loaded here, not imported: inbound.ts reaches this adapter through the registry, so a static import is a cycle.
    const { senderAllowed } = await import("./inbound.js");
    await serveWebhookUntil(
      {
        route: teamsRoute({
          appId: settings.appId,
          tenantId: settings.tenantId,
          keys: new BotKeys(BOT_FRAMEWORK_KEYS_URL),
          store: teamsReferenceStore(),
        }),
        host: settings.host,
        port: settings.port,
        allowed: (message) => senderAllowed("teams", message.senderId),
        onMessage,
        log,
      },
      signal,
    );
  },
};
