/**
 * Weixin adapter over the iLink bot API. Inbound: a long-poll on getupdates; user text messages are delivered and
 * the context_token of each sender is kept in the state file. Outbound: sendmessage to each allowed user, with the
 * context_token of that user's last message from the state file.
 * Protocol: @tencent-weixin/openclaw-weixin 2.4.10 (MIT, Tencent): dist/src/api/api.js (headers, getupdates,
 * sendmessage), dist/src/monitor/monitor.js (long-poll loop), dist/src/messaging/send.js (message body).
 * Settings come from the environment: OMC_WEIXIN_TOKEN (bot token), OMC_WEIXIN_BASE_URL (default
 * https://ilinkai.weixin.qq.com), OMC_WEIXIN_ALLOWED_USERS (recipients of notifications).
 * Bootstrap: set at least one user in OMC_WEIXIN_ALLOWED_USERS first. Sending fails without a recipient, so the
 * pairing code of an unknown sender cannot reach the owner until a recipient is set.
 */
import type { PlatformAdapter } from "./registry.js";
export interface WeixinSettings {
    token: string;
    baseUrl: string;
    recipients: string[];
}
export declare function weixinSettings(env?: NodeJS.ProcessEnv): WeixinSettings | null;
export declare function weixinStatePath(): string;
/** Build a Weixin adapter; the context tokens live in the adapter, so the two halves share one instance. */
export declare function createWeixinAdapter(options?: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}): PlatformAdapter;
export declare const weixinAdapter: PlatformAdapter;
