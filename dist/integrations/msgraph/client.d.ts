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
/** A recording above this size is refused before it is stored. */
export declare const MAX_RECORDING_BYTES: number;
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
    /** Graph sends lifecycle events here. Subscriptions longer than one hour on Teams resources require it. */
    lifecycleNotificationUrl: string;
    clientState: string;
    expirationDateTime: string;
}
export interface GraphClient {
    tokenHealth(): Promise<{
        expiresAt: string;
    }>;
    createSubscription(input: NewSubscription): Promise<GraphSubscription>;
    listSubscriptions(): Promise<GraphSubscription[]>;
    updateSubscriptionExpiration(id: string, expirationDateTime: string): Promise<GraphSubscription>;
    /**
     * The transcript text (WebVTT, or plain text when speaker attribution is off), or null when Graph has no content for it (yet). An application token reads a meeting only
     * through the user who organized it, so the path names that user.
     */
    transcriptContent(userId: string, meetingId: string, transcriptId: string): Promise<string | null>;
    /** The contentCorrelationId of the recording, which links it to the transcript of the same call. */
    recordingCorrelationId(userId: string, meetingId: string, recordingId: string): Promise<string | undefined>;
    /** The contentCorrelationId of every transcript of the meeting. */
    transcriptCorrelationIds(userId: string, meetingId: string): Promise<string[]>;
    /** The recording's bytes as a response to read as a stream. Refused when the size is known to be over the limit. */
    recordingContent(userId: string, meetingId: string, recordingId: string): Promise<Response>;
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
 * Renews every subscription of the app that expires within RENEW_WITHIN_MS of `nowMs`, to SUBSCRIPTION_LIFETIME_MS from
 * it. Nothing is scheduled here: the caller runs it from cron or a timer.
 */
export declare function renewDueSubscriptions(client: GraphClient, nowMs: number): Promise<RenewalResult>;
/**
 * True for an https URL whose host is not a name of this machine and not a loopback, private or link-local address.
 * It does not resolve names: DNS is the owner's responsibility, and Graph checks reachability itself.
 */
export declare function isPublicHttpsUrl(value: string): boolean;
