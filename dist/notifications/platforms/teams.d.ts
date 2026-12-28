/**
 * Microsoft Teams adapter. Inbound: Bot Framework activities POSTed to /teams-webhook on OMC_TEAMS_HOST:OMC_TEAMS_PORT
 * (default 127.0.0.1:8650). An activity is accepted only with a Bot Framework token for OMC_TEAMS_APP_ID whose serviceurl
 * claim is the activity's serviceUrl. Outbound: activities posted to the conversation's service URL with a
 * client-credentials token of the tenant OMC_TEAMS_TENANT_ID. Settings: OMC_TEAMS_APP_ID, OMC_TEAMS_APP_PASSWORD,
 * OMC_TEAMS_TENANT_ID, OMC_TEAMS_HOME_CHANNEL (conversation id for notifications), OMC_TEAMS_HOST, OMC_TEAMS_PORT.
 * A conversation reference (service URL, conversation id, last activity id) is kept in a local file when a message
 * arrives, so a notification can be sent to that conversation. Group messages count only when the bot is mentioned.
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import { BotKeys } from "./teams-auth.js";
import { type WebhookRoute } from "./webhook-channel.js";
import type { PlatformAdapter } from "./registry.js";
export declare const TEAMS_PATH = "/teams-webhook";
/** Bot Framework accepts about 28 KB of text per activity; longer text is sent as several activities. */
export declare const TEAMS_MAX_TEXT_CHARS = 28000;
export interface TeamsSettings {
    appId?: string;
    appPassword?: string;
    tenantId?: string;
    homeChannel?: string;
    host: string;
    port: number;
}
export declare function teamsSettings(env?: NodeJS.ProcessEnv): TeamsSettings;
export interface TeamsReference {
    serviceUrl: string;
    /** The conversation id as the platform reports it; a channel id may carry a thread suffix. */
    conversationId: string;
    activityId: string;
}
/** Conversation references by canonical conversation id. Written with owner-only permissions. */
export declare class TeamsReferenceStore {
    private readonly file;
    constructor(file: string);
    get(chat: string): TeamsReference | undefined;
    remember(chat: string, reference: TeamsReference): void;
    private read;
}
export declare function teamsReferenceStore(): TeamsReferenceStore;
/** The fields of a Bot Framework activity that the adapter reads. Every field is checked before use. */
export interface TeamsActivity {
    type?: unknown;
    id?: unknown;
    text?: unknown;
    serviceUrl?: unknown;
    from?: {
        id?: unknown;
        aadObjectId?: unknown;
        name?: unknown;
    };
    recipient?: {
        id?: unknown;
    };
    conversation?: {
        id?: unknown;
        conversationType?: unknown;
        tenantId?: unknown;
    };
    channelData?: {
        tenant?: {
            id?: unknown;
        };
    };
    entities?: Array<{
        type?: unknown;
        mentioned?: {
            id?: unknown;
        };
    }>;
}
/**
 * The inbound message of one verified activity, or null when the activity is not for the bot (other types, the bot's
 * own messages, group messages without a mention, messages without text). Throws when the activity is malformed or
 * belongs to another tenant.
 */
export declare function normalizeTeamsActivity(activity: TeamsActivity, tenantId: string): {
    message: InboundMessage;
    reference: TeamsReference;
} | null;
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
export declare function teamsRoute(options: TeamsRouteOptions): WebhookRoute;
/** Client-credentials token of the bot, cached until shortly before it expires. The secret is sent only to the token endpoint. */
export declare class TeamsBotToken {
    private readonly appId;
    private readonly appPassword;
    private readonly tenantId;
    private readonly fetchImpl;
    private readonly now;
    private cached?;
    constructor(appId: string, appPassword: string, tenantId: string, fetchImpl?: typeof fetch, now?: () => number);
    get(): Promise<string>;
}
/** The full text is cut into parts of at most TEAMS_MAX_TEXT_CHARS characters, never inside a code point. */
export declare function splitForTeams(text: string): string[];
/** Sends the notification to the home conversation, one activity per part, each replying to the last inbound activity. */
export declare function sendTeams(payload: NotificationPayload, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, store?: TeamsReferenceStore): Promise<NotificationResult>;
/**
 * beforePrompt: a typing indicator goes to the conversation while the message is handled. It is best effort and never
 * drops the message.
 */
export declare function teamsBeforePrompt(message: InboundMessage, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, store?: TeamsReferenceStore): Promise<boolean>;
export declare const teamsAdapter: PlatformAdapter;
