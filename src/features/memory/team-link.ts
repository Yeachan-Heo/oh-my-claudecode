/**
 * Team links: the tag that ties a team copy to the entry it was made from. A copy carries a line `team_entry: <tag>`, where the tag is
 * the first 24 hex characters of HMAC-SHA256 over the entry id, keyed with a key of this memory. The tag depends on the id alone, so
 * it does not change with the title, the creation time or the text, and a copy of another person's entry never carries a tag this
 * memory can produce.
 *
 * The keys are kept in the wiki folder, next to the entries and outside git. The first key signs new copies; every key recognises
 * them, because a memory synchronised from another computer may have made copies with its own key.
 */

import { createHmac, randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { terminalText } from '../../lib/terminal-text.js';
import { getWikiDir, withWikiLock } from '../../hooks/wiki/storage.js';

export const TEAM_KEYS_FILE = '.team-keys.json';

/** The keys cannot be read or do not have the file format. The message names the file and never a key. */
export class TeamKeysError extends Error {}

const KEY_PATTERN = /^[0-9a-f]{64}$/;
const TAG_LENGTH = 24;
const TAG_LINE = /^team_entry: ([0-9a-f]{24})\r?$/m;
const HEADER_END = /\n---\r?\n/;

function isTeamKey(value: unknown): value is string {
  return typeof value === 'string' && KEY_PATTERN.test(value);
}

/** The key file of this memory: the file that the readers and addTeamKeys use. */
export function keysPathOf(root: string): string {
  return join(getWikiDir(root), TEAM_KEYS_FILE);
}

function unreadable(path: string): TeamKeysError {
  return new TeamKeysError(`team keys cannot be read: ${terminalText(path)}`);
}

function writeTeamKeys(root: string, keys: readonly string[]): void {
  atomicWriteFileSync(keysPathOf(root), `${JSON.stringify({ keys })}\n`);
}

/**
 * The keys of this memory, in file order; the first one signs new copies. An empty list when there is no key file. Throws
 * TeamKeysError when the file cannot be read, is not { keys: string[] }, or holds a value that is not a 64-character lowercase hex key.
 */
export function readTeamKeys(root: string): string[] {
  return readTeamKeysFile(keysPathOf(root));
}

/**
 * The keys in the key file at `path`, read as readTeamKeys reads them. Used for the key file of another folder, which is only read.
 */
export function readTeamKeysFile(path: string): string[] {
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw unreadable(path);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw unreadable(path);
  }
  const keys = typeof data === 'object' && data !== null && 'keys' in data ? data.keys : undefined;
  if (!Array.isArray(keys) || !keys.every(isTeamKey)) throw unreadable(path);
  return keys;
}

/**
 * The keys of this memory, creating one when there is none. Call it under withWikiLock: the file is written without a lock of its own.
 */
export function ensureTeamKeysUnsafe(root: string): string[] {
  const keys = readTeamKeys(root);
  if (keys.length > 0) return keys;
  const created = [randomBytes(32).toString('hex')];
  writeTeamKeys(root, created);
  return created;
}

/**
 * Appends the valid keys that the file does not hold yet, in the order given, skipping duplicates. The first key never changes. With
 * nothing to add the file is not written and the wiki folder is not created. Throws TeamKeysError on a key file that cannot be read.
 */
export function addTeamKeys(root: string, keys: readonly string[]): void {
  const wanted = [...new Set(keys)].filter(isTeamKey);
  const missingFrom = (current: readonly string[]): string[] => wanted.filter(key => !current.includes(key));
  if (missingFrom(readTeamKeys(root)).length === 0) return;
  withWikiLock(root, () => {
    const current = readTeamKeys(root);
    const missing = missingFrom(current);
    if (missing.length > 0) writeTeamKeys(root, [...current, ...missing]);
  });
}

/** The valid keys among the values of an index.md: a value of another type gives none. */
export function teamKeysIn(data: Record<string, unknown> | null): string[] {
  const keys = data?.team_keys;
  return Array.isArray(keys) ? keys.filter(isTeamKey) : [];
}

/** The tag of an entry id under one key: the first 24 hex characters of HMAC-SHA256, the id in NFC UTF-8. */
export function teamTagOf(key: string, id: string): string {
  if (!isTeamKey(key)) throw new TypeError('team key must be 64 lowercase hex characters');
  return createHmac('sha256', Buffer.from(key, 'hex')).update(id.normalize('NFC'), 'utf-8').digest('hex').slice(0, TAG_LENGTH);
}

/** The tags of several ids under several keys: one per pair. */
export function teamTagsOf(keys: readonly string[], ids: Iterable<string>): Set<string> {
  const tags = new Set<string>();
  for (const id of ids) {
    for (const key of keys) tags.add(teamTagOf(key, id));
  }
  return tags;
}

/** The header line that carries a tag in a team copy. */
export function teamTagLine(tag: string): string {
  return `team_entry: ${tag}`;
}

/**
 * The tag in the frontmatter of a team copy, read from the raw text so that a copy with git conflict markers still counts. The first
 * tag line in the header wins. A line in the body does not count, and neither does a text without a closing `---` line.
 */
export function teamTagIn(text: string): string | null {
  const end = HEADER_END.exec(text);
  if (end === null) return null;
  return TAG_LINE.exec(text.slice(0, end.index))?.[1] ?? null;
}
