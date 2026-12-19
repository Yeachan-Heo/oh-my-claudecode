/**
 * Bot Framework token check for inbound Teams activities. The token is an RS256 JWT: its key id must be in the
 * service's JWKS, its issuer one of the accepted issuers, its audience the bot's app id, its tenant the configured tenant,
 * and its time window must hold. Only node:crypto is used; no Microsoft SDK dependency is added.
 */

import { createPublicKey, createVerify, type JsonWebKey, type KeyObject } from "node:crypto";

export const BOT_FRAMEWORK_KEYS_URL = "https://login.botframework.com/v1/.well-known/keys";
export const BOT_FRAMEWORK_ISSUER = "https://api.botframework.com";

const KEY_SET_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** A key id that is missing from a fresh key set triggers a refresh at most this often. */
const UNKNOWN_KEY_REFRESH_MS = 5 * 60 * 1000;
const CLOCK_SKEW_S = 300;

export interface BotClaims {
  iss?: unknown;
  aud?: unknown;
  exp?: unknown;
  nbf?: unknown;
  tid?: unknown;
  serviceurl?: unknown;
}

function decodeSegment(segment: string): unknown {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf-8"));
}

/** The signing keys of the Bot Framework, read from its JWKS document and cached. */
export class BotKeys {
  private keys = new Map<string, KeyObject>();
  private fetchedAt = Number.NEGATIVE_INFINITY;
  private attemptedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly url: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async keyFor(kid: string): Promise<KeyObject | undefined> {
    const fresh = this.now() - this.fetchedAt < KEY_SET_MAX_AGE_MS;
    const known = this.keys.get(kid);
    if (known && fresh) return known;
    if (!fresh || this.now() - this.attemptedAt >= UNKNOWN_KEY_REFRESH_MS) await this.refresh();
    return this.keys.get(kid);
  }

  private async refresh(): Promise<void> {
    this.attemptedAt = this.now();
    const response = await this.fetchImpl(this.url, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`key set request failed: HTTP ${response.status}`);
    const body = (await response.json()) as { keys?: Array<JsonWebKey & { kid?: unknown }> };
    const next = new Map<string, KeyObject>();
    for (const jwk of body.keys ?? []) {
      if (jwk.kty !== "RSA" || typeof jwk.kid !== "string") continue;
      next.set(jwk.kid, createPublicKey({ key: jwk, format: "jwk" }));
    }
    this.keys = next;
    this.fetchedAt = this.now();
  }
}

export interface BotTokenOptions {
  appId: string;
  tenantId: string;
  keys: BotKeys;
  now?: () => number;
}

/** Returns the claims of a valid token; throws with the reason when the token is refused. */
export async function verifyBotToken(token: string, options: BotTokenOptions): Promise<BotClaims> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("malformed token");
  const header = decodeSegment(parts[0]) as { alg?: unknown; kid?: unknown };
  if (header.alg !== "RS256" || typeof header.kid !== "string") throw new Error("unsupported token header");
  const key = await options.keys.keyFor(header.kid);
  if (!key) throw new Error("unknown signing key");
  const signed = createVerify("RSA-SHA256").update(`${parts[0]}.${parts[1]}`).verify(key, Buffer.from(parts[2], "base64url"));
  if (!signed) throw new Error("bad signature");
  const claims = decodeSegment(parts[1]) as BotClaims;
  const issuers = [BOT_FRAMEWORK_ISSUER, `https://sts.windows.net/${options.tenantId}/`];
  if (typeof claims.iss !== "string" || !issuers.includes(claims.iss)) throw new Error("issuer not accepted");
  if (claims.aud !== options.appId) throw new Error("audience mismatch");
  if (claims.tid !== undefined && claims.tid !== options.tenantId) throw new Error("tenant mismatch");
  const now = (options.now ?? Date.now)() / 1000;
  if (typeof claims.exp !== "number" || now > claims.exp + CLOCK_SKEW_S) throw new Error("token expired");
  if (typeof claims.nbf === "number" && now + CLOCK_SKEW_S < claims.nbf) throw new Error("token not yet valid");
  return claims;
}
