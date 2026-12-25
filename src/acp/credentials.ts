/**
 * Provider credentials of the ACP adapters. The key variable of a provider comes from the secrets store (the store of the
 * secrets group, OMC_ENABLE_TOOLS=secrets) under a name equal to the variable. It is added to the environment of that
 * provider's built-in adapter only, and only for an `env` entry: a protected secret goes through the egress proxy and never
 * becomes an environment variable. An adapter whose command comes from the project's config gets no key, and no key is added
 * while a login file of the provider is present.
 *
 * loginReport lists the login files of the adapters for `omc acp doctor`.
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadEntries, secretsDir } from '../../scripts/lib/secret-store.mjs';
import { isToolGroupEnabled } from '../../scripts/lib/tool-groups.mjs';
import type { AcpAgentSpec } from './config.js';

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

/** The table's entry for an alias that it names itself; an inherited name such as `constructor` or `__proto__` is no alias. */
function ownEntry<T>(table: Readonly<Record<string, T>>, alias: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(table, alias) ? table[alias] : undefined;
}

export interface StoreEntry {
  name: string;
  kind: string;
  /** Absent for a 1Password item: the store keeps only its reference. */
  value?: string;
}

/** The store's `env` values that name this provider's key variables. A protected entry is never returned. */
export function providerCredentialEnv(alias: string, entries: readonly StoreEntry[]): Record<string, string> {
  const names = ownEntry(PROVIDER_CREDENTIAL_VARS, alias) ?? [];
  const out: Record<string, string> = {};
  for (const entry of entries) {
    if (entry.kind === 'env' && entry.value !== undefined && names.includes(entry.name)) out[entry.name] = entry.value;
  }
  return out;
}

/** Whether the login file of this provider exists under home. An alias with no login file has none. */
export function hasLogin(alias: string, home: string): boolean {
  const file = ownEntry(PROVIDER_LOGIN_FILES, alias);
  return file !== undefined && existsSync(join(home, file));
}

/**
 * This provider's key from the store, for a built-in adapter only. Nothing when the spec is not the built-in one (a project entry),
 * the secrets group is off, a login of this provider is present, or the store cannot be read. The home is the adapter's own HOME.
 */
export function storedProviderCredentials(alias: string, spec: AcpAgentSpec, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (spec.origin !== 'default') return {};
  if (!isToolGroupEnabled('secrets', env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)) return {};
  if (hasLogin(alias, env.HOME ?? homedir())) return {};
  try {
    return providerCredentialEnv(alias, loadEntries(secretsDir(env)));
  } catch {
    return {};
  }
}

/** The doctor lines for the login of one provider: nothing when no login file exists. */
export function loginReport(options: { alias: string; home?: string }): string[] {
  const file = ownEntry(PROVIDER_LOGIN_FILES, options.alias);
  if (!file || !hasLogin(options.alias, options.home ?? homedir())) return [];
  return [
    `  login: ${options.alias} login-detected (${file})`,
    `  login: a key from the secrets store is not added for ${options.alias} while the login is present`,
  ];
}
