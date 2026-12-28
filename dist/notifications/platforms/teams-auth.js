/**
 * Bot Framework token check for inbound Teams activities. The token is an RS256 JWT: its key id must be in the
 * service's JWKS, its issuer one of the accepted issuers, its audience the bot's app id, its tenant the configured tenant,
 * and its time window must hold. Only node:crypto is used; no Microsoft SDK dependency is added.
 */
import { createPublicKey, createVerify } from "node:crypto";
export const BOT_FRAMEWORK_KEYS_URL = "https://login.botframework.com/v1/.well-known/keys";
export const BOT_FRAMEWORK_ISSUER = "https://api.botframework.com";
const KEY_SET_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** A key id that is missing from a fresh key set triggers a refresh at most this often. */
const UNKNOWN_KEY_REFRESH_MS = 5 * 60 * 1000;
const CLOCK_SKEW_S = 300;
function decodeSegment(segment) {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf-8"));
}
/** The signing keys of the Bot Framework, read from its JWKS document and cached. */
export class BotKeys {
    url;
    fetchImpl;
    now;
    keys = new Map();
    fetchedAt = Number.NEGATIVE_INFINITY;
    attemptedAt = Number.NEGATIVE_INFINITY;
    constructor(url, fetchImpl = fetch, now = Date.now) {
        this.url = url;
        this.fetchImpl = fetchImpl;
        this.now = now;
    }
    async keyFor(kid) {
        const fresh = this.now() - this.fetchedAt < KEY_SET_MAX_AGE_MS;
        const known = this.keys.get(kid);
        if (known && fresh)
            return known;
        if (!fresh || this.now() - this.attemptedAt >= UNKNOWN_KEY_REFRESH_MS)
            await this.refresh();
        return this.keys.get(kid);
    }
    async refresh() {
        this.attemptedAt = this.now();
        const response = await this.fetchImpl(this.url, { signal: AbortSignal.timeout(10_000) });
        if (!response.ok)
            throw new Error(`key set request failed: HTTP ${response.status}`);
        const body = (await response.json());
        const next = new Map();
        for (const jwk of body.keys ?? []) {
            if (jwk.kty !== "RSA" || typeof jwk.kid !== "string")
                continue;
            next.set(jwk.kid, createPublicKey({ key: jwk, format: "jwk" }));
        }
        this.keys = next;
        this.fetchedAt = this.now();
    }
}
/** Returns the claims of a valid token; throws with the reason when the token is refused. */
export async function verifyBotToken(token, options) {
    const parts = token.split(".");
    if (parts.length !== 3)
        throw new Error("malformed token");
    const header = decodeSegment(parts[0]);
    if (header.alg !== "RS256" || typeof header.kid !== "string")
        throw new Error("unsupported token header");
    const key = await options.keys.keyFor(header.kid);
    if (!key)
        throw new Error("unknown signing key");
    const signed = createVerify("RSA-SHA256").update(`${parts[0]}.${parts[1]}`).verify(key, Buffer.from(parts[2], "base64url"));
    if (!signed)
        throw new Error("bad signature");
    const claims = decodeSegment(parts[1]);
    const issuers = [BOT_FRAMEWORK_ISSUER, `https://sts.windows.net/${options.tenantId}/`];
    if (typeof claims.iss !== "string" || !issuers.includes(claims.iss))
        throw new Error("issuer not accepted");
    if (claims.aud !== options.appId)
        throw new Error("audience mismatch");
    if (claims.tid !== undefined && claims.tid !== options.tenantId)
        throw new Error("tenant mismatch");
    const now = (options.now ?? Date.now)() / 1000;
    if (typeof claims.exp !== "number" || now > claims.exp + CLOCK_SKEW_S)
        throw new Error("token expired");
    if (typeof claims.nbf === "number" && now + CLOCK_SKEW_S < claims.nbf)
        throw new Error("token not yet valid");
    return claims;
}
