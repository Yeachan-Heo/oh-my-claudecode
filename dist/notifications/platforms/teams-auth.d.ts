/**
 * Bot Framework token check for inbound Teams activities. The token is an RS256 JWT: its key id must be in the
 * service's JWKS, its issuer one of the accepted issuers, its audience the bot's app id, its tenant the configured tenant,
 * and its time window must hold. Only node:crypto is used; no Microsoft SDK dependency is added.
 */
import { type KeyObject } from "node:crypto";
export declare const BOT_FRAMEWORK_KEYS_URL = "https://login.botframework.com/v1/.well-known/keys";
export declare const BOT_FRAMEWORK_ISSUER = "https://api.botframework.com";
export interface BotClaims {
    iss?: unknown;
    aud?: unknown;
    exp?: unknown;
    nbf?: unknown;
    tid?: unknown;
    serviceurl?: unknown;
}
/** The signing keys of the Bot Framework, read from its JWKS document and cached. */
export declare class BotKeys {
    private readonly url;
    private readonly fetchImpl;
    private readonly now;
    private keys;
    private fetchedAt;
    private attemptedAt;
    constructor(url: string, fetchImpl?: typeof fetch, now?: () => number);
    keyFor(kid: string): Promise<KeyObject | undefined>;
    private refresh;
}
export interface BotTokenOptions {
    appId: string;
    tenantId: string;
    keys: BotKeys;
    now?: () => number;
}
/** Returns the claims of a valid token; throws with the reason when the token is refused. */
export declare function verifyBotToken(token: string, options: BotTokenOptions): Promise<BotClaims>;
