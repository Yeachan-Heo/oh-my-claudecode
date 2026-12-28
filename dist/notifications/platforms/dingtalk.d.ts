/**
 * DingTalk adapter over Stream mode. Inbound: the gateway returns a WebSocket endpoint and ticket; robot text
 * messages arrive as CALLBACK frames on the bot topic and are acknowledged. Outbound: a reply is posted to the
 * sessionWebhook of the latest one-to-one robot message from an allowed sender, with an access token from gettoken.
 * The reply listener writes that target, with its expiry, to the owner-only global state file; a send from another
 * process (a hook) reads it there.
 * Protocol: dingtalk-stream-sdk-nodejs (MIT), src/client.ts and src/constants.ts, and its example/index.ts.
 * Settings come from the environment: OMC_DINGTALK_CLIENT_ID (AppKey), OMC_DINGTALK_CLIENT_SECRET (AppSecret).
 */
import type { PlatformAdapter } from "./registry.js";
export declare const DINGTALK_ROBOT_TOPIC = "/v1.0/im/bot/messages/get";
export interface DingtalkSettings {
    clientId: string;
    clientSecret: string;
}
export declare function dingtalkSettings(env?: NodeJS.ProcessEnv): DingtalkSettings | null;
export interface SocketLike {
    send(data: string): void;
    close(): void;
    addEventListener(type: string, listener: (event: {
        data?: unknown;
    }) => void): void;
}
export type SocketConstructor = new (url: string) => SocketLike;
export interface DingtalkAdapterOptions {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    webSocketImpl?: SocketConstructor;
    /** Waits between reconnects; injected by tests. */
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}
/** Build a DingTalk adapter. Its reply target lives in the state file, so send and startInbound may be separate instances. */
export declare function createDingtalkAdapter(options?: DingtalkAdapterOptions): PlatformAdapter;
export declare const dingtalkAdapter: PlatformAdapter;
