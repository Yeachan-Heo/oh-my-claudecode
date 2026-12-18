import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getClaudeConfigDir } from '../../utils/config-dir.js';

/** A websocket subscription read from `eventWatch.subscriptions[]`. */
export interface SubscriptionConfig {
  name: string;
  /** Name of the environment variable that holds the endpoint URL; the URL itself never lives in the config. */
  endpointEnv: string;
  /** A frame passes when the value at `pointer` equals `value`. */
  filter: { pointer: string; value: unknown };
  /** JSON pointers copied from a passing frame to the adapter's stdin. */
  projection: string[];
  /** Program and arguments of the adapter. Its environment is empty. */
  adapter: string[];
}

export interface EventWatchConfig {
  tmuxKeywords: string[];
  subscriptions: SubscriptionConfig[];
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function parseSubscription(value: unknown, path: string): SubscriptionConfig {
  if (!isRecord(value)) throw new Error(`${path} must be an object`);
  const { name, endpointEnv, filter, projection, adapter } = value;
  if (typeof name !== 'string' || name === '') throw new Error(`${path}.name must be a non-empty string`);
  if (typeof endpointEnv !== 'string' || !ENV_NAME.test(endpointEnv)) {
    throw new Error(`${path}.endpointEnv must be the name of an environment variable`);
  }
  if (!isRecord(filter) || typeof filter.pointer !== 'string' || !filter.pointer.startsWith('/') || !('value' in filter)) {
    throw new Error(`${path}.filter must be { pointer: "/...", value }`);
  }
  if (!isStringArray(projection) || projection.length === 0 || projection.some((pointer) => !pointer.startsWith('/'))) {
    throw new Error(`${path}.projection must be a non-empty list of JSON pointers`);
  }
  if (!isStringArray(adapter) || adapter.length === 0) {
    throw new Error(`${path}.adapter must be a non-empty argv array`);
  }
  return { name, endpointEnv, filter: { pointer: filter.pointer, value: filter.value }, projection, adapter };
}

/**
 * Reads the `eventWatch` section of `.omc-config.json`. A missing file or
 * section gives empty settings; a malformed value is an error that names its path.
 */
export function readEventWatchConfig(file: string = join(getClaudeConfigDir(), '.omc-config.json')): EventWatchConfig {
  const empty: EventWatchConfig = { tmuxKeywords: [], subscriptions: [] };
  if (!existsSync(file)) return empty;
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const root: unknown = JSON.parse(text);
  const section: Record<string, unknown> = isRecord(root) && isRecord(root.eventWatch) ? root.eventWatch : {};

  const tmux = section.tmux === undefined ? {} : section.tmux;
  if (!isRecord(tmux)) throw new Error('eventWatch.tmux must be an object');
  const keywords = tmux.keywords === undefined ? [] : tmux.keywords;
  if (!isStringArray(keywords)) throw new Error('eventWatch.tmux.keywords must be an array of strings');

  const subscriptions = section.subscriptions === undefined ? [] : section.subscriptions;
  if (!Array.isArray(subscriptions)) throw new Error('eventWatch.subscriptions must be an array');

  return {
    tmuxKeywords: keywords,
    subscriptions: subscriptions.map((entry, index) => parseSubscription(entry, `eventWatch.subscriptions[${index}]`)),
  };
}
