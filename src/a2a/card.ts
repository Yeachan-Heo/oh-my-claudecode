/**
 * Agent card fetch and authenticated requests to a remote A2A agent.
 *
 * A 401 or 403 is retried up to two times, with the credential resolved again
 * each time (a `!command` runs again). The card is first fetched without
 * credentials, so a publicly readable card needs no secret.
 */

import { buildAuthHeaders } from './auth.js';
import { verifyAgentCardSignature } from './signature.js';
import type { A2aAgentEntry } from './registry.js';

const MAX_AUTH_RETRIES = 2;
const MAX_REDIRECTS = 5;
const AUTH_STATUSES = new Set([401, 403]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** A request that was refused before it left, with the reason code the caller reports. */
export class A2aRefusal extends Error {
  readonly code: 'cross_origin_redirect' | 'a2a_url_not_https';

  constructor(code: 'cross_origin_redirect' | 'a2a_url_not_https', message: string) {
    super(message);
    this.name = 'A2aRefusal';
    this.code = code;
  }
}

/**
 * The agent refused a request, and the credential for its retry could not be built: the login must be renewed. The renewed
 * credential was never sent, so the refused request is the last one the agent answered.
 */
export class A2aLoginError extends Error {
  readonly code: 'login_error' = 'login_error';

  constructor(agentName: string, cause: unknown) {
    super(
      `remote agent "${agentName}" refused the request and its credential could not be renewed: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = 'A2aLoginError';
  }
}

/** HTTPS, or plain HTTP only on the loopback interface. */
export function isAllowedEndpoint(url: URL): boolean {
  return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname));
}

function hasAuth(agent: A2aAgentEntry): boolean {
  return agent.auth !== undefined;
}

/**
 * Send `init` to `url` with the agent's credential. Retries 401 and 403 with a
 * freshly resolved credential, at most MAX_AUTH_RETRIES times. Without an auth
 * block there is nothing to re-resolve, so the first 401/403 is final.
 * Throws when the final response is still 401 or 403; other statuses are
 * returned for the caller to check.
 * `prebuiltAuth`, when given, is the credential already built for `url`. It is sent on the first attempt only; a retry
 * or a redirect builds the credential again.
 */
export async function fetchWithAuthRetry(
  agent: A2aAgentEntry,
  url: string,
  init: RequestInit,
  env: NodeJS.ProcessEnv = process.env,
  followRedirects = true,
  prebuiltAuth?: Record<string, string>,
): Promise<Response> {
  const retries = hasAuth(agent) ? MAX_AUTH_RETRIES : 0;
  const send = async (prebuilt?: Record<string, string>): Promise<Response> =>
    followRedirects
      ? sendFollowingRedirects(agent, url, init, env, prebuilt)
      : (await sendOnce(agent, url, init, env, prebuilt)).response;
  let response = await send(prebuiltAuth);
  for (let attempt = 0; attempt < retries && AUTH_STATUSES.has(response.status); attempt++) {
    // A 401 refuses the token itself, so an OAuth token is refreshed before the retry; a 403 is retried as it is.
    const refreshToken = response.status === 401;
    await response.body?.cancel();
    response = await send(await retryCredential(agent, url, env, refreshToken));
  }
  if (AUTH_STATUSES.has(response.status)) {
    throw new Error(`remote agent "${agent.name}" refused the request with HTTP ${response.status}`);
  }
  return response;
}

/**
 * Follow redirects by hand, so the next hop is checked before it is sent. Every hop must be https, or http on the loopback
 * interface. A credentialed request never follows to another origin, and a request with a body never follows to another
 * origin. A refused hop sends nothing.
 */
async function sendFollowingRedirects(
  agent: A2aAgentEntry,
  url: string,
  init: RequestInit,
  env: NodeJS.ProcessEnv,
  prebuiltAuth?: Record<string, string>,
): Promise<Response> {
  let target = url;
  let request = init;
  for (let hop = 0; ; hop++) {
    // The prebuilt credential applies to the first hop only; the next hops build their own.
    const { response, credentialed } = await sendOnce(agent, target, request, env, hop === 0 ? prebuiltAuth : undefined);
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    const location = response.headers.get('location');
    if (location === null) return response;
    if (hop >= MAX_REDIRECTS) {
      await response.body?.cancel();
      throw new Error(`remote agent "${agent.name}" followed more than ${MAX_REDIRECTS} redirects`);
    }
    const next = new URL(location, target);
    const crossOrigin = next.origin !== new URL(target).origin;
    if (credentialed && crossOrigin) {
      throw new A2aRefusal('cross_origin_redirect', `remote agent "${agent.name}" redirected a credentialed request to another origin`);
    }
    if (!isAllowedEndpoint(next)) {
      throw new A2aRefusal('a2a_url_not_https', `remote agent "${agent.name}" redirected to a non-https address`);
    }
    if (crossOrigin && request.body !== undefined && request.body !== null) {
      throw new A2aRefusal('cross_origin_redirect', `remote agent "${agent.name}" redirected a request with a body to another origin`);
    }
    await response.body?.cancel();
    target = next.href;
    request = redirectedInit(request, response.status);
  }
}

/** The request for the next hop: 303, and 301/302 after POST, become GET without a body, as fetch does. */
function redirectedInit(init: RequestInit, status: number): RequestInit {
  const method = (init.method ?? 'GET').toUpperCase();
  const becomesGet = status === 303 || ((status === 301 || status === 302) && method === 'POST');
  if (!becomesGet) return init;
  const next: RequestInit = { ...init, method: 'GET' };
  delete next.body;
  return next;
}

/**
 * One request with the credential, not following redirects. `prebuiltAuth`, when given, is sent instead of building the
 * credential. `credentialed` says whether a credential was sent.
 */
async function sendOnce(
  agent: A2aAgentEntry,
  url: string,
  init: RequestInit,
  env: NodeJS.ProcessEnv,
  prebuiltAuth?: Record<string, string>,
): Promise<{ response: Response; credentialed: boolean }> {
  const headers = new Headers(init.headers);
  const auth = prebuiltAuth ?? (await buildAuthHeaders(agent, url, env));
  for (const [key, value] of Object.entries(auth)) {
    headers.set(key, value);
  }
  const response = await fetch(url, {
    ...init,
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(agent.timeoutSeconds * 1000),
  });
  return { response, credentialed: Object.keys(auth).length > 0 };
}

/**
 * The credential of a retry, built again; a 401 refreshes an OAuth token first. A build that fails here is a login error, not a
 * transport error: the agent has just refused the request, and nothing was sent with the new credential.
 */
async function retryCredential(
  agent: A2aAgentEntry,
  url: string,
  env: NodeJS.ProcessEnv,
  refreshToken: boolean,
): Promise<Record<string, string>> {
  try {
    return await buildAuthHeaders(agent, url, env, { forceRefresh: refreshToken });
  } catch (error) {
    throw new A2aLoginError(agent.name, error);
  }
}

/**
 * The agent card: the inline `agent_card_json` when given, otherwise the card at
 * `agent_card_url`. The URL is fetched without credentials first; only a 401 or
 * 403 on that fetch leads to a retry with the configured auth. A redirect is not
 * followed: the card is read from the URL in the entry, and a 3xx is an error.
 */
export async function fetchAgentCard(
  agent: A2aAgentEntry,
  env: NodeJS.ProcessEnv = process.env,
  options: { withCredentials?: boolean } = {},
): Promise<unknown> {
  if (agent.agentCardJson) {
    verifyAgentCardSignature(agent.agentCardJson, env);
    return agent.agentCardJson;
  }
  const url = agent.agentCardUrl;
  if (!url) throw new Error(`remote agent "${agent.name}" has no agent card location`);

  const anonymous = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(agent.timeoutSeconds * 1000) });
  let response = anonymous;
  if (AUTH_STATUSES.has(anonymous.status) && hasAuth(agent)) {
    await anonymous.body?.cancel();
    if (options.withCredentials === false) {
      throw new Error(
        `agent card for "${agent.name}" is protected (HTTP ${anonymous.status}); set authorization_url and token_url in the entry, then run omc a2a login again`,
      );
    }
    response = await fetchWithAuthRetry(agent, url, {}, env, false);
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new Error(`agent card for "${agent.name}" redirected (HTTP ${response.status}); redirects are not followed, set agent_card_url to the final address`);
  }
  if (!response.ok) {
    throw new Error(`agent card for "${agent.name}" returned HTTP ${response.status}`);
  }
  const card: unknown = await response.json();
  verifyAgentCardSignature(card, env);
  return card;
}
