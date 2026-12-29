/**
 * WeCom adapter for a self-built app. Inbound: WeCom posts encrypted XML to the callback URL; the URL is verified
 * with a GET, then each POST is checked by signature, decrypted and delivered when it is a text message. Outbound:
 * text is sent with message/send to the allowed users, with an access_token from gettoken.
 * Protocol: developer.work.weixin.qq.com (callback configuration; message/send; gettoken). The signature and AES
 * scheme is ported from WecomCrypto in @wecom/aibot-node-sdk (MIT), src/wecom-crypto/index.ts.
 * Settings come from the environment: OMC_WECOM_CORP_ID, OMC_WECOM_AGENT_ID, OMC_WECOM_SECRET (send),
 * OMC_WECOM_TOKEN, OMC_WECOM_ENCODING_AES_KEY, OMC_WECOM_PORT and OMC_WECOM_HOST (callback listener, bound to
 * 127.0.0.1 by default), and OMC_WECOM_ALLOWED_USERS (recipients of notifications).
 * Bootstrap: set at least one user in OMC_WECOM_ALLOWED_USERS first. Sending fails without a recipient, so the
 * pairing code of an unknown sender cannot reach the owner until a recipient is set.
 */
import type { InboundHandler, PlatformAdapter } from "./registry.js";
/** message/send accepts at most 2048 bytes of text per message; longer text is split. */
export declare const WECOM_TEXT_LIMIT_BYTES = 2048;
export interface WecomSettings {
    corpId: string;
    agentId: string;
    secret: string;
    recipients: string[];
    token?: string;
    encodingAESKey?: string;
    host: string;
    port?: number;
}
export declare function wecomSettings(env?: NodeJS.ProcessEnv): WecomSettings | null;
/** Signature and AES-256-CBC for WeCom callbacks; the receiveId is the corp id of a self-built app. */
export declare class WecomCrypto {
    private readonly token;
    private readonly receiveId;
    private readonly aesKey;
    private readonly iv;
    constructor(token: string, encodingAESKey: string, receiveId: string);
    /** SHA-1 over the sorted concatenation of token, timestamp, nonce and the encrypted text. */
    signature(timestamp: string, nonce: string, encrypt: string): string;
    verify(signature: string, timestamp: string, nonce: string, encrypt: string): boolean;
    /** Decrypt to the message text. Layout: 16 random bytes, 4-byte big-endian length, message, receiveId. */
    decrypt(encrypt: string): string;
}
export interface WecomRequest {
    method: string;
    query: URLSearchParams;
    body: string;
}
export interface WecomResponse {
    status: number;
    body: string;
}
/**
 * Answer one callback request. A GET verifies the URL with the decrypted echostr; a POST is decrypted and, when it is
 * a text message, delivered to onMessage. Pure: no sockets, so tests call it directly.
 */
export declare function handleWecomCallback(request: WecomRequest, crypto: WecomCrypto, onMessage: InboundHandler, log: (message: string) => void): WecomResponse;
/** Split text into pieces of at most maxBytes UTF-8 bytes, never inside a character. */
export declare function splitUtf8(text: string, maxBytes: number): string[];
/** Build a WeCom adapter; the token cache lives in the adapter, so the two halves share one instance. */
export declare function createWecomAdapter(options?: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
}): PlatformAdapter;
export declare const wecomAdapter: PlatformAdapter;
