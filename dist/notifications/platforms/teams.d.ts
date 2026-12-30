/**
 * Microsoft Teams adapter. Inbound: Bot Framework activities POSTed to /api/messages on OMC_TEAMS_HOST:OMC_TEAMS_PORT
 * (default 127.0.0.1:8650). An activity is accepted only with a Bot Framework token for OMC_TEAMS_APP_ID whose serviceurl
 * claim is the activity's serviceUrl. Outbound: activities posted to the conversation's service URL with a
 * client-credentials token of the tenant OMC_TEAMS_TENANT_ID. Settings: OMC_TEAMS_APP_ID, OMC_TEAMS_APP_PASSWORD,
 * OMC_TEAMS_TENANT_ID, OMC_TEAMS_HOME_CHANNEL (conversation id for notifications), OMC_TEAMS_HOST, OMC_TEAMS_PORT,
 * OMC_TEAMS_REQUIRE_MENTION (default 1: group messages count only when the bot is mentioned).
 * A conversation reference (service URL, conversation id, last activity id) is kept in a local file when a message
 * arrives, so a notification can be sent to that conversation. An approval request is an Adaptive Card whose submit
 * actions come back as the decision words. GET /health answers ok. With OMC_CHANNEL_MEDIA=1 the files of an activity
 * are named in the webhook request and fetched when the message is handled (deferred-media.ts); a sender outside the
 * allow list gets no file fetched.
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import { BotKeys } from "./teams-auth.js";
import { type WebhookRoute } from "./webhook-channel.js";
import type { PlatformAdapter } from "./registry.js";
export declare const TEAMS_PATH = "/api/messages";
/** Bot Framework accepts about 28 KB of text per activity; longer text is sent as several activities. */
export declare const TEAMS_MAX_TEXT_CHARS = 28000;
export interface TeamsSettings {
    appId?: string;
    appPassword?: string;
    tenantId?: string;
    homeChannel?: string;
    host: string;
    port: number;
    requireMention: boolean;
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
    replyToId?: unknown;
    /** The data of an Adaptive Card submit action. */
    value?: {
        omcDecision?: unknown;
    };
    attachments?: Array<{
        contentType?: unknown;
        contentUrl?: unknown;
        name?: unknown;
        content?: unknown;
    }>;
}
/** Files of an activity that were saved: their count, and the part each one left in the text (see inbound-media.ts). */
export interface TeamsAttachmentResult {
    fileCount: number;
    parts: readonly string[];
}
/**
 * The inbound message of one verified activity, or null when the activity is not for the bot (other types, the bot's
 * own messages, group messages without a mention, messages with neither text nor saved attachments). Throws when the
 * activity is malformed or belongs to another tenant.
 */
export declare function normalizeTeamsActivity(activity: TeamsActivity, tenantId: string, requireMention?: boolean, attachments?: TeamsAttachmentResult): {
    message: InboundMessage;
    reference: TeamsReference;
} | null;
export interface TeamsRouteOptions {
    appId: string;
    tenantId: string;
    keys: BotKeys;
    store: TeamsReferenceStore;
    now?: () => number;
    requireMention?: boolean;
    /** The sender gate. A sender it refuses gets no message, and no file of its activity is named. */
    allowed: (senderId: string) => boolean;
    /** Receives one line for each message of a sender the gate refuses. */
    log?: (line: string) => void;
}
/**
 * The webhook route. The token is verified before the activity is parsed, and its serviceurl claim must name the
 * activity's service URL. The sender gate runs before anything else is kept. The conversation reference is stored
 * before the message is handed on. The files of the message are only named here; they are fetched by the adapter's
 * beforePrompt hook, after the 200 answer.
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
export interface TeamsMediaOptions {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    /** Where the files of messages are saved. Defaults to the global notify/teams-inbox folder. */
    inboxDir?: string;
    /** Largest file that is not an image, in bytes. Defaults to notifications.reply.mediaMaxMb. */
    maxBytes?: number;
    /** Sender gate; defaults to the Teams allow list. */
    allowed?: (senderId: string) => boolean;
    /** Turns an audio file into its text. Defaults to the channel audio transcription. */
    transcribe?: (audioPath: string) => Promise<string>;
}
/**
 * Fetches the deferred files of a Teams message and sets its text, in the adapter's beforePrompt hook. Returns false
 * when the sender is no longer allowed, before any file is fetched. Never throws.
 */
export declare function renderTeamsMedia(message: InboundMessage, options?: TeamsMediaOptions): Promise<boolean>;
export declare const teamsAdapter: PlatformAdapter;
