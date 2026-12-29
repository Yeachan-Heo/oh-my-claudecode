/**
 * OAuth 2.0 authorization code flow with PKCE for a remote A2A agent, and the
 * token file it leaves behind. Behaviour follows gemini-cli
 * docs/core/remote-agents.md (Apache-2.0): browser sign-in, tokens persisted
 * for later requests, endpoints taken from the agent card when the entry does
 * not set them.
 *
 * Tokens live in `<getOmcConfigDir()>/a2a-tokens/<name>.json` with mode 0600.
 * They are never printed, never put in a command line, and never sent to an
 * endpoint that is not https (plain http is allowed on loopback only). A stored
 * token is used only with the agent card, client and token URL it was issued for.
 */
import { z } from 'zod';
import { type A2aAgentEntry, type OAuthAuth, type SecretSource } from './registry.js';
declare const storedTokensSchema: z.ZodObject<{
    access_token: z.ZodString;
    token_type: z.ZodOptional<z.ZodString>;
    refresh_token: z.ZodOptional<z.ZodString>;
    /** Epoch milliseconds. Absent when the server did not state a lifetime. */
    expires_at: z.ZodOptional<z.ZodNumber>;
    token_url: z.ZodString;
    /** The binding: a token is used only with this client, card and token URL. Files without these fields are invalid. */
    client_id: z.ZodString;
    agent_card_url: z.ZodOptional<z.ZodString>;
}, "strip", z.ZodTypeAny, {
    client_id: string;
    access_token: string;
    token_url: string;
    expires_at?: number | undefined;
    refresh_token?: string | undefined;
    agent_card_url?: string | undefined;
    token_type?: string | undefined;
}, {
    client_id: string;
    access_token: string;
    token_url: string;
    expires_at?: number | undefined;
    refresh_token?: string | undefined;
    agent_card_url?: string | undefined;
    token_type?: string | undefined;
}>;
export type StoredTokens = z.infer<typeof storedTokensSchema>;
export declare function oauthTokenFile(name: string): string;
/** The PKCE code challenge for a verifier (method S256). */
export declare function codeChallenge(verifier: string): string;
/** Refuse an endpoint that would receive a secret over plain http, unless it is on loopback. */
export declare function requireSecureEndpoint(url: string): void;
export declare function readStoredTokens(name: string): StoredTokens | undefined;
/** Write through a temporary file and rename, so a reader never sees a partial token file. */
export declare function writeStoredTokens(name: string, tokens: StoredTokens): void;
export interface AuthorizationCodeInput {
    name: string;
    auth: OAuthAuth;
    source: SecretSource;
    authorizationUrl: string;
    tokenUrl: string;
    env: NodeJS.ProcessEnv;
    /** Scopes to request; the caller takes them from the entry, or from the card when the entry has none. */
    scopes?: string[];
    /** The card the endpoints came from, if any: stored with the token. */
    agentCardUrl?: string;
    /** Receives the authorization address, so a person can open it when no browser starts. */
    onAuthorizationUrl: (url: string) => void;
}
/** Sign in once: open the browser, wait for the loopback callback, exchange the code (with the PKCE verifier) for tokens. */
export declare function runAuthorizationCodeFlow(input: AuthorizationCodeInput): Promise<StoredTokens>;
/**
 * The access token to send now. A stored token that is near expiry is
 * refreshed first and the new tokens are written back; the refresh token is
 * kept when the server does not issue a new one. With `forceRefresh` the token
 * is refreshed even when it is not near expiry, because the resource refused it.
 */
export declare function oauthAccessToken(agent: A2aAgentEntry, auth: OAuthAuth, env: NodeJS.ProcessEnv, options?: {
    forceRefresh?: boolean;
}): Promise<string>;
export {};
