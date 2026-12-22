/**
 * The GitHub identity of the agent's GitHub tools: one named profile (`githubIdentity` in .omc-config.json) whose gh runs
 * use a private gh config directory under the OMC config directory, and, for a pat profile, the bot token. The caller's
 * own gh login is not read or changed. The profile kinds and their rules follow the design in openclaw
 * docs/gateway/config-tools/github-identity.md (MIT); the code is written for OMC.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { z } from 'zod';
import { normalizeGhHost, tokenVariableForHost } from '../lib/github-view-auth.js';
import { NO_HOOK_BUDGET_MS, secretsEnvironment } from '../notifications/secrets-helper.js';
import { getClaudeConfigDir } from '../utils/config-dir.js';

const CONFIG_FILE = '.omc-config.json';
const BOT_TOKEN_NAME = 'OMC_GITHUB_BOT_TOKEN';
/** gh reads these in its own precedence; a profile replaces them, so the caller's login cannot leak into its runs. */
const TOKEN_VARIABLES = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'] as const;
const PROFILE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** A pat profile has no API base URL, so its token belongs to github.com. */
const PAT_HOST = 'github.com';

const profileId = z
  .string()
  .regex(PROFILE_ID, 'profileId must be 1 to 40 lowercase letters, digits or dashes, starting with a letter or digit');
const gitAuthor = z.object({ name: z.string().min(1), email: z.string().min(1) }).strict();
const permissions = z.record(z.enum(['read', 'write']));
const apiBaseUrl = z
  .string()
  .url()
  .refine((value) => new URL(value).protocol === 'https:', 'apiBaseUrl must be https');

const profileSchema = z.discriminatedUnion('kind', [
  z.object({ profileId, kind: z.literal('pat'), gitAuthor: gitAuthor.optional() }).strict(),
  z.object({ profileId, kind: z.literal('oauth'), gitAuthor: gitAuthor.optional() }).strict(),
  z
    .object({
      profileId,
      kind: z.literal('app-installation'),
      gitAuthor: gitAuthor.optional(),
      appId: z.number().int().positive(),
      installationId: z.number().int().positive(),
      permissions,
      apiBaseUrl: apiBaseUrl.optional(),
    })
    .strict(),
]);

export type GithubProfile = z.infer<typeof profileSchema>;

/**
 * The profile of the config file, or undefined when none is configured. A profile that is present but invalid throws,
 * so the tools refuse to act rather than fall back to the caller's login.
 */
export function loadGithubProfile(configDir: string = getClaudeConfigDir()): GithubProfile | undefined {
  const file = join(configDir, CONFIG_FILE);
  if (!existsSync(file)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`githubIdentity: ${CONFIG_FILE} is not valid JSON`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const section = (raw as Record<string, unknown>).githubIdentity;
  if (section === undefined) return undefined;
  const parsed = profileSchema.safeParse(section);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue.path.length > 0 ? `githubIdentity.${issue.path.join('.')}` : 'githubIdentity';
    throw new Error(`${where}: ${issue.message}`);
  }
  return parsed.data;
}

/** The private gh config directory of a profile: `<config dir>/.omc/gh/<profileId>`. */
export function ghConfigDirFor(profile: GithubProfile, configDir: string = getClaudeConfigDir()): string {
  return join(configDir, '.omc', 'gh', profile.profileId);
}

/**
 * The gh environment of a profile: its private directory and, for a pat profile, the bot token from OMC_GITHUB_BOT_TOKEN
 * (read through the secrets helper when it is on). The token travels in the environment only, never in argv or a file.
 */
export function identityEnv(
  profile: GithubProfile,
  configDir: string = getClaudeConfigDir(),
): { GH_CONFIG_DIR: string; GH_TOKEN?: string; GH_ENTERPRISE_TOKEN?: string } {
  const dir = ghConfigDirFor(profile, configDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  if (profile.kind !== 'pat') return { GH_CONFIG_DIR: dir };
  const token = secretsEnvironment(NO_HOOK_BUDGET_MS)[BOT_TOKEN_NAME];
  if (!token) {
    throw new Error(`githubIdentity: ${BOT_TOKEN_NAME} is not set, so the pat profile "${profile.profileId}" has no token`);
  }
  // The variable is the one gh reads the token of PAT_HOST from, the same rule the reads of readIdentity use.
  return { GH_CONFIG_DIR: dir, [tokenVariableForHost(PAT_HOST)]: token };
}

/** The host the gh runs of a profile reach: the API base URL's host, or github.com when the profile names none. */
export function profileHost(profile: GithubProfile): string {
  const apiBaseUrl = profile.kind === 'app-installation' ? profile.apiBaseUrl : undefined;
  return normalizeGhHost(new URL(apiBaseUrl ?? 'https://api.github.com').host);
}

/**
 * The environment for a gh run under a profile: the process environment without any gh token variable, with the
 * profile's overlay added, and GH_HOST pinned to the profile's host after both, so neither the caller's environment nor
 * the overlay can move the run to another host. The caller's token therefore never reaches a profile run. Every gh run
 * under a profile goes through here.
 */
export function identityProcessEnv(profile: GithubProfile, overlay: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of TOKEN_VARIABLES) delete env[name];
  return { ...env, ...overlay, GH_HOST: profileHost(profile) };
}
