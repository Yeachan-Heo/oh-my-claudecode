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

import { createHash, randomBytes } from 'crypto';
import { spawn } from 'child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { createServer, type ServerResponse } from 'http';
import { dirname, join } from 'path';
import { z } from 'zod';
import { getOmcConfigDir } from '../utils/config-dir.js';
import {
  isSecureEndpoint,
  resolveSecret,
  type A2aAgentEntry,
  type OAuthAuth,
  type SecretSource,
} from './registry.js';

const LOGIN_TIMEOUT_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** A token this close to its expiry is refreshed before use. */
const REFRESH_MARGIN_MS = 60_000;

const storedTokensSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  refresh_token: z.string().min(1).optional(),
  /** Epoch milliseconds. Absent when the server did not state a lifetime. */
  expires_at: z.number().optional(),
  token_url: z.string().url(),
  /** The binding: a token is used only with this client, card and token URL. Files without these fields are invalid. */
  client_id: z.string().min(1),
  agent_card_url: z.string().optional(),
});

// expires_in is read by lifetimeSeconds: a bad value must not fail the whole response.
const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  expires_in: z.unknown().optional(),
  refresh_token: z.string().min(1).optional(),
});

/** The token lifetime in seconds when the server sends a positive number or a numeric string; otherwise the lifetime is unknown. */
function lifetimeSeconds(value: unknown): number | undefined {
  const seconds = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

export type StoredTokens = z.infer<typeof storedTokensSchema>;
type TokenResponse = z.infer<typeof tokenResponseSchema>;

export function oauthTokenFile(name: string): string {
  return join(getOmcConfigDir(), 'a2a-tokens', `${name}.json`);
}

/** The PKCE code challenge for a verifier (method S256). */
export function codeChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

/** Refuse an endpoint that would receive a secret over plain http, unless it is on loopback. */
export function requireSecureEndpoint(url: string): void {
  if (isSecureEndpoint(url)) return;
  throw new Error(`OAuth endpoint ${new URL(url).origin} must use https (plain http is allowed only on loopback)`);
}

export function readStoredTokens(name: string): StoredTokens | undefined {
  const file = oauthTokenFile(name);
  if (!existsSync(file)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    raw = undefined;
  }
  const parsed = storedTokensSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`the stored OAuth token for "${name}" is not valid; run omc a2a login ${name}`);
  return parsed.data;
}

/** Write through a temporary file and rename, so a reader never sees a partial token file. */
export function writeStoredTokens(name: string, tokens: StoredTokens): void {
  const file = oauthTokenFile(name);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify(tokens, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, file);
}

async function clientFields(auth: OAuthAuth, source: SecretSource, env: NodeJS.ProcessEnv): Promise<Record<string, string>> {
  const fields: Record<string, string> = { client_id: auth.client_id };
  if (auth.client_secret) fields.client_secret = await resolveSecret(auth.client_secret, source, env);
  return fields;
}

async function requestTokens(tokenUrl: string, form: Record<string, string>): Promise<TokenResponse> {
  const response = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
    // A redirect is not followed: the form holds the client secret and the refresh token, and would be sent again.
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  // The body is not echoed: an error page may repeat what was sent.
  if (!response.ok) throw new Error(`token endpoint returned HTTP ${response.status}`);
  const parsed = tokenResponseSchema.safeParse(await response.json());
  if (!parsed.success) throw new Error('token endpoint returned no access_token');
  return parsed.data;
}

/** The fields that tie a stored token to one entry. */
type TokenBinding = Pick<StoredTokens, 'client_id' | 'agent_card_url' | 'token_url'>;

function toStored(response: TokenResponse, binding: TokenBinding, keptRefreshToken?: string): StoredTokens {
  const lifetime = lifetimeSeconds(response.expires_in);
  return {
    access_token: response.access_token,
    token_type: response.token_type,
    refresh_token: response.refresh_token ?? keptRefreshToken,
    expires_at: lifetime === undefined ? undefined : Date.now() + lifetime * 1000,
    ...binding,
  };
}

/** Start the browser on the address. BROWSER names the command (the address is its last argument); otherwise the platform opener. A missing opener is not fatal: the address is printed for manual use. */
function openBrowser(url: string, env: NodeJS.ProcessEnv): Promise<void> {
  const configured = env.BROWSER?.trim();
  const [command, args] = configured ? [configured, [url]] : platformOpener(url);
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, stdio: 'ignore', detached: true, windowsHide: true });
    child.once('error', () => resolve());
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

function platformOpener(url: string): [string, string[]] {
  if (process.platform === 'darwin') return ['open', [url]];
  if (process.platform === 'win32') return ['rundll32', ['url.dll,FileProtocolHandler', url]];
  return ['xdg-open', [url]];
}

interface CallbackListener {
  redirectUri: string;
  code: Promise<string>;
  close: () => void;
}

/** A loopback listener on a random port that receives the authorization response once. */
function listenForCallback(state: string): Promise<CallbackListener> {
  let resolveCode: (code: string) => void = () => undefined;
  let rejectCode: (error: Error) => void = () => undefined;
  const code = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  // The rejection is awaited later; this keeps it from surfacing as unhandled before that.
  code.catch(() => undefined);

  const respond = (res: ServerResponse, status: number, text: string): void => {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(text);
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/callback') {
      respond(res, 404, '');
      return;
    }
    if (url.searchParams.get('error')) {
      respond(res, 400, 'Sign-in was not completed. You can close this tab.');
      rejectCode(new Error('the authorization server refused the sign-in'));
      return;
    }
    const value = url.searchParams.get('code');
    if (url.searchParams.get('state') !== state || !value) {
      respond(res, 400, 'Sign-in was not completed. You can close this tab.');
      rejectCode(new Error('the authorization response did not match this sign-in'));
      return;
    }
    respond(res, 200, 'Signed in. You can close this tab.');
    resolveCode(value);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('the callback listener has no port'));
        return;
      }
      resolve({
        redirectUri: `http://127.0.0.1:${address.port}/callback`,
        code,
        close: () => {
          server.close();
        },
      });
    });
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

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
export async function runAuthorizationCodeFlow(input: AuthorizationCodeInput): Promise<StoredTokens> {
  requireSecureEndpoint(input.authorizationUrl);
  requireSecureEndpoint(input.tokenUrl);
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(16).toString('base64url');
  const callback = await listenForCallback(state);
  try {
    const authorization = new URL(input.authorizationUrl);
    authorization.searchParams.set('response_type', 'code');
    authorization.searchParams.set('client_id', input.auth.client_id);
    authorization.searchParams.set('redirect_uri', callback.redirectUri);
    authorization.searchParams.set('state', state);
    authorization.searchParams.set('code_challenge', codeChallenge(verifier));
    authorization.searchParams.set('code_challenge_method', 'S256');
    if (input.scopes && input.scopes.length > 0) {
      authorization.searchParams.set('scope', input.scopes.join(' '));
    }
    const url = authorization.toString();
    input.onAuthorizationUrl(url);
    await openBrowser(url, input.env);

    const code = await withTimeout(callback.code, LOGIN_TIMEOUT_MS, 'sign-in was not completed in time');
    const response = await requestTokens(input.tokenUrl, {
      ...(await clientFields(input.auth, input.source, input.env)),
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: callback.redirectUri,
    });
    return toStored(response, {
      client_id: input.auth.client_id,
      agent_card_url: input.agentCardUrl,
      token_url: input.tokenUrl,
    });
  } finally {
    callback.close();
  }
}

/**
 * The access token to send now. A stored token that is near expiry is
 * refreshed first and the new tokens are written back; the refresh token is
 * kept when the server does not issue a new one. With `forceRefresh` the token
 * is refreshed even when it is not near expiry, because the resource refused it.
 */
export async function oauthAccessToken(
  agent: A2aAgentEntry,
  auth: OAuthAuth,
  env: NodeJS.ProcessEnv,
  options: { forceRefresh?: boolean } = {},
): Promise<string> {
  const name = agent.name;
  const stored = readStoredTokens(name);
  if (!stored) throw new Error(`no OAuth token is stored for "${name}"; run omc a2a login ${name}`);
  // The entry may have been edited since the login: a token for another card, client or token URL is never sent or refreshed.
  if (
    stored.client_id !== auth.client_id ||
    stored.agent_card_url !== agent.agentCardUrl ||
    (auth.token_url !== undefined && stored.token_url !== auth.token_url)
  ) {
    throw new Error(`the stored OAuth token for "${name}" was issued for another agent card, client or token URL; run omc a2a login ${name}`);
  }
  if (!options.forceRefresh && (stored.expires_at === undefined || stored.expires_at - Date.now() > REFRESH_MARGIN_MS)) {
    return stored.access_token;
  }
  if (!stored.refresh_token) {
    // Nothing to refresh with: the token is sent as it is and the resource gives the final answer.
    if (options.forceRefresh) return stored.access_token;
    throw new Error(`the OAuth token for "${name}" has expired and has no refresh token; run omc a2a login ${name}`);
  }
  requireSecureEndpoint(stored.token_url);
  const response = await requestTokens(stored.token_url, {
    ...(await clientFields(auth, agent.source, env)),
    grant_type: 'refresh_token',
    refresh_token: stored.refresh_token,
  });
  const next = toStored(
    response,
    { client_id: stored.client_id, agent_card_url: stored.agent_card_url, token_url: stored.token_url },
    stored.refresh_token,
  );
  writeStoredTokens(name, next);
  return next.access_token;
}
