/**
 * The memory blacklist (OMC_MEMORY_GUARD=1): patterns that no memory write may contain.
 *
 * Entries live in .omc/memory/blacklist.json of the repository: every worktree of one repository shares the list.
 * The global library has a list of its own, global-memory/blacklist.json, beside its wiki; assertNotBlacklistedInWiki checks a
 * library write against that list and against the list of the project the write comes from.
 * A substring entry matches without regard to case;
 * a regex entry is compiled case-insensitively. memory_blacklist add runs safe-regex on it (memory-guard-tools.ts), so a regex entry
 * that can take exponential time is refused when it is added; the hook and the write checks only compile it. safe-regex is a heuristic: it refuses nested repetition and too many
 * quantifiers, but some overlapping alternations under a repetition (for example (a|aa)+$) pass it,
 * so a regex entry can still run slowly. The pattern length is capped at MAX_REGEX_LENGTH.
 */

import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync } from 'fs';
import { basename, dirname, join, resolve } from 'path';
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

/** blacklistRootOf of each directory whose git lookup answered, kept for the life of the process: the PreToolUse hook reads the list on every tool call. */
const blacklistRootCache = new Map<string, string>();

/**
 * The root every worktree of one repository shares: the top level of the main worktree, found from the git common dir.
 * A root that is not a worktree of a normal repository (a submodule, a directory outside git) stands for itself.
 * The answer is kept per directory for the life of the process once git has answered, so git runs once for each directory.
 * A failed or slow git lookup returns root and is not kept: the next check asks git again.
 */
export function blacklistRootOf(root: string): string {
  const key = resolve(root);
  const cached = blacklistRootCache.get(key);
  if (cached !== undefined) return cached;
  const shared = gitCommonRootOf(root);
  if (shared === null) return root;
  blacklistRootCache.set(key, shared);
  return shared;
}

/** The shared root from git, or null when git did not answer (not a repository, a missing directory, a failed or slow call). */
function gitCommonRootOf(root: string): string | null {
  try {
    // No --path-format: it needs git 2.31. The common dir may come back relative to root, so it is resolved against root.
    const commonDir = resolve(root, execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: root,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 5000,
    }).trim());
    return basename(commonDir) === '.git' ? dirname(commonDir) : root;
  } catch {
    return null;
  }
}

/** The blacklist file of the repository `root` belongs to: one list for all of its worktrees. */
export function blacklistPath(root: string): string {
  return join(getOmcRoot(blacklistRootOf(root)), 'memory', 'blacklist.json');
}

export function readBlacklist(root: string): BlacklistEntry[] {
  return readBlacklistFile(blacklistPath(root));
}

function readBlacklistFile(path: string): BlacklistEntry[] {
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
  refuseMatching(readBlacklist(root), texts);
}

/** Throws `BLACKLISTED:<id>` when any of the texts matches one of the entries. */
function refuseMatching(entries: BlacklistEntry[], texts: string[]): void {
  for (const entry of entries) {
    let matched = false;
    try {
      matched = texts.some(text => blacklistMatches(entry, text));
    } catch (error) {
      throw new Error(`blacklist entry ${entry.id} cannot be checked: ${(error as Error).message}; repair or remove it`);
    }
    if (matched) throw new Error(`BLACKLISTED:${entry.id}`);
  }
}

/**
 * A place a memory write goes to: a project root, or the global library with the project its writes come from (GlobalWiki in
 * hooks/wiki/storage.ts). Structural here, so this layer does not import the wiki.
 */
export type BlacklistTarget = string | { readonly wikiDir: string; readonly project: string };

/** The library's own list: blacklist.json beside its wiki directory, so global-memory/blacklist.json for global-memory/wiki. */
function libraryBlacklistPath(wikiDir: string): string {
  return join(dirname(wikiDir), 'blacklist.json');
}

/**
 * Throws `BLACKLISTED:<id>` when a text matches an entry of the list the write goes to. A project is checked against its own list.
 * The global library is checked against its own list and then against the list of the project the write comes from. Only with the
 * guard on.
 */
export function assertNotBlacklistedInWiki(target: BlacklistTarget, texts: string[]): void {
  if (typeof target === 'string') {
    assertNotBlacklisted(target, texts);
    return;
  }
  if (!memoryGuardEnabled()) return;
  refuseMatching(readBlacklistFile(libraryBlacklistPath(target.wikiDir)), texts);
  refuseMatching(readBlacklist(target.project), texts);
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
 * A path and text that the stored memory `previous` already holds are not new, so they do not refuse the write; every new or
 * changed text does, and so does a text the caller writes into an auto-filled field such as a script name or a hot path.
 */
export function assertNoBlacklistedField(root: string, value: unknown, previous: unknown = null): void {
  if (!memoryGuardEnabled()) return;
  const entries = readBlacklist(root);
  if (entries.length === 0) return;
  const stored = new Set(storedTextsOf(previous, '', []).map(({ path, text, isKey }) => `${isKey}\n${path}\n${text}`));
  for (const { path, text, isKey } of storedTextsOf(value, '', [])) {
    // A schema key name is part of the schema, not text the user wrote, so it does not refuse the write.
    if (isKey && SCHEMA_KEYS.has(text)) continue;
    if (stored.has(`${isKey}\n${path}\n${text}`)) continue;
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
