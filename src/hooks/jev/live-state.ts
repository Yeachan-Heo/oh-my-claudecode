/**
 * The state of the Jev judgment points and of the breaker, as `omc jev status` and the HUD read it. Reading it sends no
 * request, starts no process and parses no log: it reads the environment, the env block of the Claude Code settings
 * file and the breaker file.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { breakerSettings, readBreaker, type BreakerSettings, type OpenBreaker } from '../../../scripts/lib/jev-breaker.mjs';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { ACTIVATED_POINTS, pointState, type JevCoreConfig } from './config.js';

export type JevPointState = 'off' | 'shadow' | 'active';

/** The settings file the Jev variables of its env block were read from, and what was found there. */
export interface JevSettingsFile {
  path: string;
  state: 'read' | 'not found' | 'unreadable';
}

export interface JevPointLiveState {
  name: string;
  state: JevPointState;
}

export interface JevLiveState {
  /** The state of each named point, in the order the names were given. */
  points: JevPointLiveState[];
  /** The breaker settings of this endpoint and key; undefined without OMC_JEV_BREAKER or OMC_JEV_MAX_RPM. */
  breaker: BreakerSettings | undefined;
  /** The breaker that is open at the time of the read, or undefined. */
  open: OpenBreaker | undefined;
}

/** The state of each named point under this configuration. */
export function readPointStates(config: JevCoreConfig, names: readonly string[]): JevPointLiveState[] {
  return names.map((name) => ({ name, state: pointState(name, config, ACTIVATED_POINTS) }));
}

/** The points and the breaker of this configuration at `now`. A missing or corrupt breaker file is a closed breaker. */
export function readJevLiveState(
  env: NodeJS.ProcessEnv,
  config: JevCoreConfig,
  names: readonly string[],
  now: number,
): JevLiveState {
  const breaker = breakerSettings(env, config.endpoint, config.apiKey);
  return { points: readPointStates(config, names), breaker, open: readBreaker(breaker, now) };
}

/** The Jev variables: TYPESAFE_API_KEY and every OMC_JEV* name. */
function isJevName(name: string): boolean {
  return name === 'TYPESAFE_API_KEY' || name.startsWith('OMC_JEV');
}

/**
 * The environment the Jev commands read: the process environment first, then the Jev variables of the env block
 * of the settings object. A variable the process environment sets to a non-empty value keeps it; an unset or empty
 * one takes the settings value. Claude Code starts the hooks with the same env block, so both read the same values.
 * The HUD passes the settings object it has already parsed, so the settings file is not read a second time.
 */
export function jevEnvironmentFromSettings(processEnv: NodeJS.ProcessEnv, settings: unknown): NodeJS.ProcessEnv {
  let block: Record<string, unknown> = {};
  const envBlock = settings !== null && typeof settings === 'object' ? (settings as { env?: unknown }).env : undefined;
  if (envBlock !== null && typeof envBlock === 'object' && !Array.isArray(envBlock)) block = envBlock as Record<string, unknown>;
  const env: NodeJS.ProcessEnv = { ...processEnv };
  for (const [name, value] of Object.entries(block)) {
    if (!isJevName(name) || (typeof value !== 'string' && typeof value !== 'number')) continue;
    if (env[name] === undefined || env[name] === '') env[name] = String(value);
  }
  return env;
}

/**
 * The environment the Jev commands read from the settings file (settings.json in the Claude Code configuration
 * directory, the file the rest of the CLI reads), see jevEnvironmentFromSettings. Project settings
 * (.claude/settings.json) are not read.
 */
export function jevEnvironment(
  processEnv: NodeJS.ProcessEnv,
  settingsPath: string = join(getClaudeConfigDir(), 'settings.json'),
): { env: NodeJS.ProcessEnv; settingsFile: JevSettingsFile } {
  let settings: unknown = null;
  let state: JevSettingsFile['state'] = 'read';
  try {
    settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
  } catch (error) {
    state = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'not found' : 'unreadable';
  }
  return { env: jevEnvironmentFromSettings(processEnv, settings), settingsFile: { path: settingsPath, state } };
}
