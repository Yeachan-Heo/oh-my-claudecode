/**
 * The installation token of a GitHub App, for the reads of an app-installation profile. The app signs a short JWT with its
 * private key (RS256, node:crypto), asks the API for a token that names one repository and the configured permissions,
 * and checks the reply before the token is used. Nothing stores the token: each fetch mints a new one.
 */

import { createSign } from 'crypto';

const DEFAULT_API_BASE_URL = 'https://api.github.com';
const REQUEST_TIMEOUT_MS = 10_000;
const JWT_BACKDATE_SEC = 60;
const JWT_LIFETIME_SEC = 540;
/** Access levels in increasing order: a reply may grant no more than was asked. */
const LEVEL_RANK: Record<string, number> = { read: 1, write: 2, admin: 3 };

export interface MintOptions {
  appId: number;
  installationId: number;
  /** owner/name. The token names only this repository. */
  repo: string;
  permissions: Record<string, 'read' | 'write'>;
  privateKeyPem: string;
  apiBaseUrl?: string;
  /** The clock in seconds; the current time by default. */
  nowSec?: number;
  /** The fetch of the reply; the global fetch by default. */
  fetchImpl?: typeof fetch;
}

const base64url = (text: string): string => Buffer.from(text, 'utf8').toString('base64url');

/** A JWT that identifies the app, valid for ten minutes at most, signed with RS256. */
export function createAppJwt(appId: number, privateKeyPem: string, nowSec: number): string {
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(
    JSON.stringify({ iat: nowSec - JWT_BACKDATE_SEC, exp: nowSec + JWT_LIFETIME_SEC, iss: String(appId) }),
  );
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(privateKeyPem).toString('base64url')}`;
}

/**
 * The token of the reply, once the reply is checked: it names exactly the one repository, and it grants no permission
 * that was not asked for (except GitHub's own `metadata: read`), nor a higher level than was asked. Anything else throws,
 * and the token is never returned.
 */
function checkedToken(reply: unknown, repo: string, requested: Record<string, 'read' | 'write'>): string {
  if (typeof reply !== 'object' || reply === null) throw new Error('app token reply is not an object');
  const { token, repositories, permissions } = reply as Record<string, unknown>;
  if (typeof token !== 'string' || token === '') throw new Error('app token reply has no token');
  // Repository names are case-insensitive on GitHub, and full_name comes back in its canonical case.
  const fullName = Array.isArray(repositories) && repositories.length === 1 ? (repositories[0] as { full_name?: unknown } | null)?.full_name : undefined;
  const named = typeof fullName === 'string' && fullName.toLowerCase() === repo.toLowerCase();
  if (!named) throw new Error(`installation-mismatch: the app token does not name exactly ${repo}`);
  const granted = typeof permissions === 'object' && permissions !== null ? (permissions as Record<string, unknown>) : {};
  for (const [name, level] of Object.entries(granted)) {
    const asked = requested[name];
    const rank = typeof level === 'string' ? LEVEL_RANK[level] : undefined;
    // GitHub adds `metadata: read` to every installation token, so it is not refused when it was not asked for.
    if (asked === undefined && name === 'metadata' && level === 'read') continue;
    if (asked === undefined || rank === undefined || rank > LEVEL_RANK[asked]) {
      throw new Error(`permissions-mismatch: the app token grants ${name}: ${String(level)}, not asked for`);
    }
  }
  return token;
}

/** Mints an installation token for one repository. A refused request reports its status, never the reply body. */
export async function mintInstallationToken(options: MintOptions): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const jwt = createAppJwt(options.appId, options.privateKeyPem, nowSec);
  const baseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, '');
  const repoName = options.repo.slice(options.repo.indexOf('/') + 1);
  const response = await fetchImpl(`${baseUrl}/app/installations/${options.installationId}/access_tokens`, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${jwt}`,
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify({ repositories: [repoName], permissions: options.permissions }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`app token request failed: HTTP ${response.status}`);
  return checkedToken(await response.json(), options.repo, options.permissions);
}
