/**
 * The gh environment of a github_view read under the configured identity, and the key that names its view in the view
 * cache. Without a profile the reads keep the caller's login. An app-installation profile mints its token only when the
 * view is fetched, so a stored view costs no token.
 */

import { resolveAuth, tokenVariableForHost, type ResolvedAuth, type ViewCredential } from '../lib/github-view-auth.js';
import { NO_HOOK_BUDGET_MS, secretsEnvironment } from '../notifications/secrets-helper.js';
import { mintInstallationToken } from './app-token.js';
import { identityEnv, identityProcessEnv, loadGithubProfile } from './profile.js';

export interface ReadIdentity {
  /** Whose credentials fetch the view (the cache key and the bound gh credential); undefined turns the view cache off. */
  auth: () => Promise<{ key: string; credential?: ViewCredential } | undefined>;
  /** The environment for a gh fetch. An app profile mints its installation token here, once per fetch. */
  env: () => Promise<NodeJS.ProcessEnv>;
}

/** The GH_HOST of an API base URL, port included. github.com needs none: gh uses its own host then. */
function ghHostFor(apiBaseUrl: string | undefined): { GH_HOST?: string } {
  if (apiBaseUrl === undefined) return {};
  const { host } = new URL(apiBaseUrl);
  return host === 'api.github.com' ? {} : { GH_HOST: host };
}

/** A private key may arrive with its line breaks written as the two characters backslash and n. */
function pemFrom(value: string): string {
  return value.includes('\n') ? value : value.replace(/\\n/g, '\n');
}

/** The read identity for `repo`. Throws when a configured profile is invalid or its token is not set. */
export function readIdentity(repo: string, cwd: string = process.cwd()): ReadIdentity {
  const profile = loadGithubProfile();
  if (!profile) {
    return { auth: (): Promise<ResolvedAuth | undefined> => resolveAuth(repo, cwd), env: async () => process.env };
  }
  if (profile.kind !== 'app-installation') {
    const env = identityProcessEnv(identityEnv(profile));
    return { auth: () => resolveAuth(repo, cwd, env), env: async () => env };
  }
  if (profile.apiBaseUrl !== undefined && new URL(profile.apiBaseUrl).protocol === 'http:') {
    // gh does not read over http, so a read through a plain-http API host would not be verified.
    throw new Error('githubIdentity: apiBaseUrl is http, and gh reads only over https; a loopback http address is for publishing only');
  }
  return {
    // The base URL is part of the key: the same installation id on two hosts is two different views.
    auth: async () => ({ key: `app:${profile.appId}:${profile.installationId}${profile.apiBaseUrl ? `:${profile.apiBaseUrl}` : ''}` }),
    env: async () => {
      const privateKey = secretsEnvironment(NO_HOOK_BUDGET_MS).OMC_GITHUB_APP_PRIVATE_KEY;
      if (!privateKey) {
        throw new Error(`githubIdentity: OMC_GITHUB_APP_PRIVATE_KEY is not set, so the app profile "${profile.profileId}" cannot read`);
      }
      const token = await mintInstallationToken({
        appId: profile.appId,
        installationId: profile.installationId,
        // gh takes [HOST/]OWNER/REPO; the installation token names only OWNER/REPO.
        repo: repo.split('/').slice(-2).join('/'),
        permissions: profile.permissions,
        privateKeyPem: pemFrom(privateKey),
        apiBaseUrl: profile.apiBaseUrl,
      });
      const { GH_CONFIG_DIR } = identityEnv(profile);
      // The token goes to the variable gh reads for this host: GH_TOKEN for github.com, GH_ENTERPRISE_TOKEN otherwise.
      const apiHost = new URL(profile.apiBaseUrl ?? 'https://api.github.com').hostname;
      return identityProcessEnv({ GH_CONFIG_DIR, [tokenVariableForHost(apiHost)]: token, ...ghHostFor(profile.apiBaseUrl) });
    },
  };
}
