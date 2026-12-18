/**
 * Provider credentials of the ACP adapters. The key variable of a provider comes from the secrets store (the store of the
 * secrets group, OMC_ENABLE_TOOLS=secrets) under a name equal to the variable. It is added to the environment of that
 * provider's adapter only, and only for an `env` entry: a protected secret goes through the egress proxy and never becomes an
 * environment variable.
 *
 * loginReport lists the login files of the adapters. A login takes precedence over a key: when a login is present, the adapter
 * uses it and not the key.
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadEntries, secretsDir } from '../../scripts/lib/secret-store.mjs';
import { isToolGroupEnabled } from '../../scripts/lib/tool-groups.mjs';
import { adapterEnv } from './client.js';

/** The variables of each provider's key, by agent alias. The container variants are not used by host adapters. */
export const PROVIDER_CREDENTIAL_VARS: Readonly<Record<string, readonly string[]>> = {
  claude: ['ANTHROPIC_API_KEY'],
  codex: ['OPENAI_API_KEY'],
  gemini: ['GEMINI_API_KEY'],
  opencode: ['OPENCODE_API_KEY'],
};

/** The login file of each provider, relative to the home directory. */
export const PROVIDER_LOGIN_FILES: Readonly<Record<string, string>> = {
  claude: '.claude/.credentials.json',
  codex: '.codex/auth.json',
  gemini: '.gemini/oauth_creds.json',
  pi: '.pi/agent/auth.json',
  opencode: '.local/share/opencode/auth.json',
};

export interface StoreEntry {
  name: string;
  kind: string;
  value: string;
}

/** The store's `env` values that name this provider's key variables. A protected entry is never returned. */
export function providerCredentialEnv(alias: string, entries: readonly StoreEntry[]): Record<string, string> {
  const names = PROVIDER_CREDENTIAL_VARS[alias] ?? [];
  const out: Record<string, string> = {};
  for (const entry of entries) {
    if (entry.kind === 'env' && names.includes(entry.name)) out[entry.name] = entry.value;
  }
  return out;
}

/** The environment of one provider's adapter: the base allowlist plus this provider's credentials. */
export function buildAdapterEnv(options: {
  alias: string;
  envAllow: string[];
  env?: NodeJS.ProcessEnv;
  entries: readonly StoreEntry[];
}): NodeJS.ProcessEnv {
  return {
    ...adapterEnv(options.envAllow, options.env ?? process.env),
    ...providerCredentialEnv(options.alias, options.entries),
  };
}

/** This provider's credentials from the store, when the secrets group is on. Nothing when it is off or the store cannot be read. */
export function storedProviderCredentials(alias: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (!isToolGroupEnabled('secrets', env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)) return {};
  try {
    return providerCredentialEnv(alias, loadEntries(secretsDir(env)));
  } catch {
    return {};
  }
}

/** The doctor lines for the login of one provider: nothing when no login file exists. */
export function loginReport(options: { alias: string; home?: string }): string[] {
  const file = PROVIDER_LOGIN_FILES[options.alias];
  if (!file || !existsSync(join(options.home ?? homedir(), file))) return [];
  return [
    `  login: ${options.alias} login-detected (${file})`,
    `  login: a login takes precedence over the key of ${options.alias}; a key in the environment is not used while the login is present`,
  ];
}
