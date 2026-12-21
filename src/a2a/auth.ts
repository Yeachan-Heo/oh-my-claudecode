/**
 * Request credentials for a remote A2A agent. Secret values are resolved on
 * every call, so a `!command` or a gcloud token is fresh for each attempt.
 */

import { execFile } from 'child_process';
import { oauthAccessToken } from './oauth.js';
import { resolveSecret, type A2aAgentEntry } from './registry.js';

const GCLOUD_TIMEOUT_MS = 30_000;

/**
 * Hosts that google-credentials may send an access token to. Any other host is refused before gcloud runs. *.run.app is not
 * on the list: Cloud Run is multi-tenant, so any account can register a host there and receive the user's token.
 */
export function isGoogleOwnedHost(hostname: string): boolean {
  return hostname.endsWith('.googleapis.com');
}

function runGcloudAccessToken(env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    // On Windows gcloud is a .cmd file, which only a shell can start.
    execFile(
      'gcloud',
      ['auth', 'print-access-token'],
      { env, timeout: GCLOUD_TIMEOUT_MS, windowsHide: true, shell: process.platform === 'win32' },
      (error, stdout) => {
        if (error) {
          reject(new Error('gcloud auth print-access-token failed; run `gcloud auth login`'));
          return;
        }
        const token = stdout.trim();
        if (!token) {
          reject(new Error('gcloud auth print-access-token returned an empty token'));
          return;
        }
        resolve(token);
      },
    );
  });
}

/**
 * Headers that authenticate one request to `url`. Returns an empty object when
 * the entry has no `auth` block. Throws (without a network request) when the
 * credential cannot be used for this host.
 */
export async function buildAuthHeaders(
  agent: A2aAgentEntry,
  url: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { forceRefresh?: boolean } = {},
): Promise<Record<string, string>> {
  const auth = agent.auth;
  if (!auth) return {};
  const source = agent.source;

  switch (auth.type) {
    case 'apiKey': {
      const header = auth.name ?? 'X-API-Key';
      return { [header]: await resolveSecret(auth.key, source, env) };
    }
    case 'http': {
      if ('token' in auth) {
        return { Authorization: `Bearer ${await resolveSecret(auth.token, source, env)}` };
      }
      if ('username' in auth) {
        const user = await resolveSecret(auth.username, source, env);
        const password = await resolveSecret(auth.password, source, env);
        return { Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` };
      }
      return { Authorization: `${auth.scheme} ${await resolveSecret(auth.value, source, env)}` };
    }
    case 'google-credentials': {
      const target = new URL(url);
      if (!isGoogleOwnedHost(target.hostname)) {
        throw new Error(`google-credentials is only sent to *.googleapis.com, not to ${target.hostname}`);
      }
      if (target.protocol !== 'https:') {
        throw new Error(`google-credentials is only sent over https, not to ${target.origin}`);
      }
      return { Authorization: `Bearer ${await runGcloudAccessToken(env)}` };
    }
    case 'oauth': {
      return { Authorization: `Bearer ${await oauthAccessToken(agent.name, auth, source, env, options)}` };
    }
  }
}
