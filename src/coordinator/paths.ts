import { join } from 'node:path';
import { getGlobalOmcStatePath } from '../utils/paths.js';
import { CoordinatorError } from './envelope.js';

/**
 * Locations of the coordinator state under the global OMC state root (the same root the hook scripts use,
 * scripts/lib/global-state-root.mjs). A session key names its event file, so it must be a plain token.
 */

const KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function coordinatorStateDir(): string {
  return getGlobalOmcStatePath('coordinator');
}

export function registryPath(): string {
  return join(coordinatorStateDir(), 'sessions.json');
}

export function registryLockPath(): string {
  return join(coordinatorStateDir(), 'sessions.json.lock');
}

export function eventsPathFor(key: string): string {
  return join(coordinatorStateDir(), 'events', `${assertKey(key)}.jsonl`);
}

export function answersPathFor(questionId: string): string {
  return join(coordinatorStateDir(), 'answers', `${assertKey(questionId)}.json`);
}

export function permissionsPathFor(requestId: string): string {
  return join(coordinatorStateDir(), 'permissions', `${assertKey(requestId)}.json`);
}

export function settingsDir(): string {
  return join(coordinatorStateDir(), 'settings');
}

export function backupsDir(): string {
  return join(coordinatorStateDir(), 'backups');
}

export function isSessionKey(value: unknown): value is string {
  return typeof value === 'string' && KEY_PATTERN.test(value);
}

export function assertKey(value: string): string {
  if (!isSessionKey(value)) throw new CoordinatorError('invalid_key', 'the key must be 1 to 128 letters, digits, "-" or "_"');
  return value;
}
