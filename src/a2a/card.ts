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
const AUTH_STATUSES = new Set([401, 403]);

function hasAuth(agent: A2aAgentEntry): boolean {
  return agent.auth !== undefined;
}

/**
 * Send `init` to `url` with the agent's credential. Retries 401 and 403 with a
 * freshly resolved credential, at most MAX_AUTH_RETRIES times. Without an auth
 * block there is nothing to re-resolve, so the first 401/403 is final.
 * Throws when the final response is still 401 or 403; other statuses are
 * returned for the caller to check.
 */
export async function fetchWithAuthRetry(
  agent: A2aAgentEntry,
  url: string,
  init: RequestInit,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  const retries = hasAuth(agent) ? MAX_AUTH_RETRIES : 0;
  let response = await sendOnce(agent, url, init, env, false);
  for (let attempt = 0; attempt < retries && AUTH_STATUSES.has(response.status); attempt++) {
    // A 401 refuses the token itself, so an OAuth token is refreshed before the retry; a 403 is retried as it is.
    const refreshToken = response.status === 401;
    await response.body?.cancel();
    response = await sendOnce(agent, url, init, env, refreshToken);
  }
  if (AUTH_STATUSES.has(response.status)) {
    throw new Error(`remote agent "${agent.name}" refused the request with HTTP ${response.status}`);
  }
  return response;
}

async function sendOnce(
  agent: A2aAgentEntry,
  url: string,
  init: RequestInit,
  env: NodeJS.ProcessEnv,
  forceRefresh: boolean,
): Promise<Response> {
  const headers = new Headers(init.headers);
  for (const [key, value] of Object.entries(await buildAuthHeaders(agent, url, env, { forceRefresh }))) {
    headers.set(key, value);
  }
  // A redirect is not followed: the credential headers would go wherever it points, for example to another origin.
  return fetch(url, {
    ...init,
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(agent.timeoutSeconds * 1000),
  });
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
    response = await fetchWithAuthRetry(agent, url, {}, env);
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
