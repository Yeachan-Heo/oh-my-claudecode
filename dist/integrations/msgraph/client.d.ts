/**
 * Microsoft Graph client for the msgraph channel source and the `omc msgraph` commands. It takes an application token
 * with the client credentials flow and calls the v1.0 endpoints. `fetch` is a parameter, so tests answer it with
 * fakes. A secret never appears in an error message.
 */
export declare const GRAPH_BASE_URL = "https://graph.microsoft.com/v1.0";
/** A subscription is created with this lifetime, under the 72-hour limit for transcript subscriptions. */
export declare const SUBSCRIPTION_LIFETIME_MS: number;
/** `maintain` renews a subscription that expires within this window. */
export declare const RENEW_WITHIN_MS: number;
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
export interface GraphCredentials {
    tenantId: string;
    clientId: string;
    clientSecret: string;
}
export interface GraphSubscription {
    id: string;
    resource?: string;
    notificationUrl?: string;
    expirationDateTime: string;
}
export interface NewSubscription {
    resource: string;
    notificationUrl: string;
    clientState: string;
    expirationDateTime: string;
}
/** A meeting as Graph addresses it with an application token: under the user that organized it. */
export interface MeetingRef {
    userId: string;
    meetingId: string;
}
export interface GraphClient {
    tokenHealth(): Promise<{
        expiresAt: string;
    }>;
    createSubscription(input: NewSubscription): Promise<GraphSubscription>;
    listSubscriptions(): Promise<GraphSubscription[]>;
    updateSubscriptionExpiration(id: string, expirationDateTime: string): Promise<GraphSubscription>;
    /** The transcript as WebVTT, or null when Graph has no transcript for it. */
    transcriptContent(meeting: MeetingRef, transcriptId: string): Promise<string | null>;
    recordingIds(meeting: MeetingRef): Promise<string[]>;
    recordingContent(meeting: MeetingRef, recordingId: string): Promise<Uint8Array>;
    /** Posts a text message to a chat and returns the message id. */
    postChatMessage(chatId: string, text: string): Promise<string>;
}
export declare class GraphError extends Error {
    readonly status: number;
    constructor(message: string, status: number);
}
/** Reads the three app registration values. A refusal names the variable and never prints a value. */
export declare function readGraphCredentials(env: NodeJS.ProcessEnv): GraphCredentials;
export interface GraphClientOptions {
    credentials: GraphCredentials;
    fetch?: FetchLike;
    now?: () => number;
}
export declare function createGraphClient(options: GraphClientOptions): GraphClient;
export interface RenewalResult {
    renewed: GraphSubscription[];
    /** Each failed renewal; the other subscriptions are still tried. */
    failed: {
        id: string;
        error: string;
    }[];
}
/**
 * Renews the subscriptions that expire within RENEW_WITHIN_MS of `nowMs`, to SUBSCRIPTION_LIFETIME_MS from it. With
 * `acceptedResources`, only subscriptions on those resources are renewed (an entry ending in `*` matches by prefix).
 * Nothing is scheduled here: the caller runs it from cron or a timer.
 */
export declare function renewDueSubscriptions(client: GraphClient, nowMs: number, acceptedResources?: readonly string[]): Promise<RenewalResult>;
/**
 * True for an https URL whose host is not a name of this machine and not a loopback, private or link-local address.
 * It does not resolve names: DNS is the owner's responsibility, and Graph checks reachability itself.
 */
export declare function isPublicHttpsUrl(value: string): boolean;
