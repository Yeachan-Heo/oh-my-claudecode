/**
 * The memory blacklist (OMC_MEMORY_GUARD=1): patterns that no memory write may contain.
 *
 * Entries live in .omc/memory/blacklist.json of the repository: every worktree of one repository shares the list.
 * A substring entry matches without regard to case;
 * a regex entry is compiled case-insensitively and must pass safe-regex when it is added and again
 * when it is checked. safe-regex is a heuristic: it refuses nested repetition and too many
 * quantifiers, but some overlapping alternations under a repetition (for example (a|aa)+$) pass it,
 * so a regex entry can still run slowly. The pattern length is capped at MAX_REGEX_LENGTH.
 */

import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync } from 'fs';
import { basename, dirname, join, resolve } from 'path';
import safe from 'safe-regex';
import { atomicWriteFileSync } from '../atomic-write.js';
import { getOmcRoot } from '../worktree-paths.js';
import { memoryGuardEnabled } from './config.js';

export type BlacklistKind = 'substring' | 'regex';

export interface BlacklistEntry {
  /** bl-<8 hex digits> of the kind and the pattern */
  id: string;
  pattern: string;
  kind: BlacklistKind;
  reason: string;
  /** ISO time the entry was added */
  createdAt: string;
}

/** Longest regex pattern accepted; the limit used by loom's conflict rules. */
export const MAX_REGEX_LENGTH = 256;

/** blacklistRootOf of each directory, kept for the life of the process: the PreToolUse hook reads the list on every tool call. */
const blacklistRootCache = new Map<string, string>();

/**
 * The root every worktree of one repository shares: the top level of the main worktree, found from the git common dir.
 * A root that is not a worktree of a normal repository (a submodule, a directory outside git) stands for itself.
 * The answer is kept per directory for the life of the process, so git runs once for each directory.
 */
export function blacklistRootOf(root: string): string {
  const key = resolve(root);
  const cached = blacklistRootCache.get(key);
  if (cached !== undefined) return cached;
  const shared = gitCommonRootOf(root);
  blacklistRootCache.set(key, shared);
  return shared;
}

function gitCommonRootOf(root: string): string {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: root,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    return basename(commonDir) === '.git' ? dirname(commonDir) : root;
  } catch {
    return root;
  }
}

/** The blacklist file of the repository `root` belongs to: one list for all of its worktrees. */
export function blacklistPath(root: string): string {
  return join(getOmcRoot(blacklistRootOf(root)), 'memory', 'blacklist.json');
}

export function readBlacklist(root: string): BlacklistEntry[] {
  const path = blacklistPath(root);
  if (!existsSync(path)) return [];
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    parsed = null;
  }
  if (!Array.isArray(parsed)) throw new Error(`${path} is not a JSON array of blacklist entries; repair or remove the file`);
  return parsed as BlacklistEntry[];
}

function writeBlacklist(root: string, entries: BlacklistEntry[]): void {
  mkdirSync(dirname(blacklistPath(root)), { recursive: true });
  atomicWriteFileSync(blacklistPath(root), `${JSON.stringify(entries, null, 2)}\n`);
}

/** The compiled regex of a regex entry. Throws when the pattern is too long, invalid or unsafe. */
function compileRegex(pattern: string): RegExp {
  if (pattern.length > MAX_REGEX_LENGTH) {
    throw new Error(`regex pattern is longer than ${MAX_REGEX_LENGTH} characters`);
  }
  let compiled: RegExp;
  try {
    compiled = new RegExp(pattern, 'i');
  } catch {
    throw new Error('regex pattern does not compile');
  }
  if (!safe(compiled)) {
    throw new Error('regex pattern is unsafe: nested repetition can run in exponential time');
  }
  return compiled;
}

/** Throws when the pattern cannot be used as a blacklist entry of this kind. */
export function validatePattern(pattern: string, kind: BlacklistKind): void {
  if (pattern.length === 0) throw new Error('blacklist pattern is empty');
  if (kind === 'regex') compileRegex(pattern);
}

/** True when the text contains what the entry names. */
export function blacklistMatches(entry: BlacklistEntry, text: string): boolean {
  if (entry.kind === 'substring') return text.toLowerCase().includes(entry.pattern.toLowerCase());
  return compileRegex(entry.pattern).test(text);
}

/** Add an entry, or return the existing one with the same kind and pattern. */
export function addBlacklistEntry(
  root: string,
  input: { pattern: string; kind: BlacklistKind; reason: string },
): BlacklistEntry {
  validatePattern(input.pattern, input.kind);
  const id = `bl-${createHash('sha256').update(`${input.kind}\n${input.pattern}`).digest('hex').slice(0, 8)}`;
  const entries = readBlacklist(root);
  const existing = entries.find(entry => entry.id === id);
  if (existing) return existing;
  const entry: BlacklistEntry = {
    id,
    pattern: input.pattern,
    kind: input.kind,
    reason: input.reason,
    createdAt: new Date().toISOString(),
  };
  writeBlacklist(root, [...entries, entry]);
  return entry;
}

/** Remove an entry. True when one was removed. */
export function removeBlacklistEntry(root: string, id: string): boolean {
  const entries = readBlacklist(root);
  const kept = entries.filter(entry => entry.id !== id);
  if (kept.length === entries.length) return false;
  writeBlacklist(root, kept);
  return true;
}

/**
 * Throws `BLACKLISTED:<id>` when any of the texts matches an entry. Only with the guard on;
 * every write through the memory tools and every restore (lifecycle undo and merge) calls it. Hooks that write
 * notes directly (the <remember> tags) do not.
 */
export function assertNotBlacklisted(root: string, texts: string[]): void {
  if (!memoryGuardEnabled()) return;
  for (const entry of readBlacklist(root)) {
    let matched = false;
    try {
      matched = texts.some(text => blacklistMatches(entry, text));
    } catch (error) {
      throw new Error(`blacklist entry ${entry.id} cannot be checked: ${(error as Error).message}; repair or remove it`);
    }
    if (matched) throw new Error(`BLACKLISTED:${entry.id}`);
  }
}

interface StoredText {
  path: string;
  text: string;
  /** True when the text is an object key, not a value. */
  isKey: boolean;
}

/** Object keys the project memory schema defines (project-memory/types.ts). A key of these names is part of the schema, not text the user wrote. */
const SCHEMA_KEYS = new Set([
  'version', 'lastScanned', 'projectRoot', 'techStack', 'languages', 'name', 'confidence', 'markers', 'frameworks',
  'category', 'packageManager', 'runtime', 'build', 'buildCommand', 'testCommand', 'lintCommand', 'devCommand',
  'scripts', 'conventions', 'namingStyle', 'importStyle', 'testPattern', 'fileOrganization', 'structure',
  'isMonorepo', 'workspaces', 'mainDirectories', 'gitBranches', 'defaultBranch', 'branchingStrategy', 'customNotes',
  'timestamp', 'source', 'content', 'conflicted', 'conflict_with', 'directoryMap', 'path', 'purpose', 'fileCount',
  'lastAccessed', 'keyFiles', 'hotPaths', 'accessCount', 'type', 'userDirectives', 'id', 'directive', 'context',
  'priority', 'expiresAt',
]);

/** Fields of a note or directive that the writers and the guard set: its id, time, source, priority, expiry and conflict flags. */
const AUTO_ITEM_FIELDS = new Set(['timestamp', 'source', 'priority', 'id', 'expiresAt', 'conflicted', 'conflict_with']);

/**
 * True for a field the tools fill in, by its path (array indexes read as []): the version, the scan time and the project
 * root; the directory map and the hot paths the trackers keep; the script names the detector reads; and the item fields above.
 */
function isAutoFilled(path: string): boolean {
  const shape = path.replace(/\[\d+\]/g, '[]');
  if (shape === 'version' || shape === 'lastScanned' || shape === 'projectRoot') return true;
  if (/^(directoryMap|hotPaths|build\.scripts)(\.|\[|$)/.test(shape)) return true;
  const item = /^(?:customNotes|userDirectives)\[\]\.([A-Za-z_]+)/.exec(shape);
  return item !== null && AUTO_ITEM_FIELDS.has(item[1]);
}

/** Every string value and every object key under `value`, with the path that holds it. */
function storedTextsOf(value: unknown, path: string, out: StoredText[]): StoredText[] {
  if (typeof value === 'string') {
    out.push({ path, text: value, isKey: false });
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => storedTextsOf(item, `${path}[${index}]`, out));
  } else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      const child = path ? `${path}.${key}` : key;
      out.push({ path: child, text: key, isKey: true });
      storedTextsOf(item, child, out);
    }
  }
  return out;
}

/**
 * Throws `BLACKLISTED:<id>` when a string value or an object key anywhere in `value` matches an entry.
 * Values are matched as text, not as the JSON that holds them, so an escaped quote or a newline still matches.
 * The message names the field and the way out. Only with the guard on.
 */
export function assertNoBlacklistedField(root: string, value: unknown): void {
  if (!memoryGuardEnabled()) return;
  const entries = readBlacklist(root);
  if (entries.length === 0) return;
  for (const { path, text, isKey } of storedTextsOf(value, '', [])) {
    // A schema key name or a field the tools fill in is not text the user wrote, so it does not refuse the write.
    if (isKey ? SCHEMA_KEYS.has(text) || isAutoFilled(path) : isAutoFilled(path)) continue;
    for (const entry of entries) {
      let matched = false;
      try {
        matched = blacklistMatches(entry, text);
      } catch (error) {
        throw new Error(`blacklist entry ${entry.id} cannot be checked: ${(error as Error).message}; repair or remove it`);
      }
      if (matched) {
        throw new Error(`BLACKLISTED:${entry.id} in project memory ${isKey ? 'key name' : 'field'} ${path}. Edit the memory to remove that text, or remove the entry with memory_blacklist (remove). A note or directive can also be deleted with memory_blacklist (add, sweep: true).`);
      }
    }
  }
}
