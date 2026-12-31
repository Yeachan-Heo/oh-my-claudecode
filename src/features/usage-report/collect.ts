import { createHash } from 'crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, unlinkSync } from 'fs';
import { readFile, stat } from 'fs/promises';
import { basename, dirname, join, resolve } from 'path';
import { loadConfig } from '../../config/loader.js';
import { atomicWriteJsonSync, ensureDirSync } from '../../lib/atomic-write.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { repoOf } from '../../../scripts/lib/auto-check-config.mjs';
import { listTranscripts } from '../../../scripts/lib/transcript-reader.mjs';
import { codexHomeDirectory, rolloutFiles } from '../session-import/discover.js';
import { readClaudeUsage } from './claude-usage.js';
import { readCodexUsage, type UsageEvent } from './codex-usage.js';

/** The usage of the Claude Code and Codex transcripts in one window. */
export interface UsageCollection {
  /** The rows dated at or after the window start, one per usage. */
  events: UsageEvent[];
  /** The rows without a readable time, left out of `events`: their count, and their tokens (input, output and both cache counts). */
  undated: { rows: number; tokens: number };
  /** What could not be counted, one line each. */
  warnings: string[];
  /** Compressed Codex rollouts in the window: they are counted here and not read. */
  notRead: number;
}

type Kind = 'claude' | 'codex' | 'compressed';
interface Listed { file: string; kind: Kind }
// The device and the inode are kept as text: a Windows file index has 64 bits, past the exact range of a number.
interface Identity { size: number; mtimeMs: number; dev: string; ino: string }
type Source = Listed & Identity;
/** The rows of one file as they were last read, with the file identity they belong to. */
interface Memo extends Identity { events: UsageEvent[] }

const WORKTREES_FILE = 'worktrees.json';

/**
 * Usage of the window that starts at `sinceMs`, from the transcripts under the Claude config directory, the Codex home and the
 * config directories of the CLI team accounts. The rows of each file are kept in the usage state whatever the window, and a file
 * whose size, modification time and identity did not change is not read again. A row written in several files counts once.
 * Subagent transcripts count too; the result holds only usage numbers and the names the transcripts give, never conversation text.
 */
export async function collectUsage({ sinceMs }: { sinceMs: number }): Promise<UsageCollection> {
  const warnings: string[] = [];
  const sources = await statListed(await listFiles(sourceRoots(warnings), warnings), warnings);
  pruneMemos(new Set(sources.map((source) => basename(memoPath(source.file)))));

  let notRead = 0;
  const rows: UsageEvent[] = [];
  for (const source of distinctFiles(sources)) {
    if (source.kind === 'compressed') {
      if (source.mtimeMs >= sinceMs) notRead += 1;
      continue;
    }
    // A Codex file from before the window still gives its dated rows, so that a copy of its turns written in the window is recognized as a copy.
    const outside = source.mtimeMs < sinceMs;
    if (outside && source.kind === 'claude') continue;
    for (const row of await eventsOf(source, warnings)) {
      if (!outside || row.ts !== null) rows.push(row);
    }
  }

  const events: UsageEvent[] = [];
  const undated = { rows: 0, tokens: 0 };
  for (const row of dedupe(rows)) {
    if (row.ts === null) {
      undated.rows += 1;
      undated.tokens += row.input + row.output + row.cacheCreation + row.cacheRead;
    } else if (Date.parse(row.ts) >= sinceMs) {
      events.push(row);
    }
  }
  recordWorktrees(rows.flatMap((row) => (row.cwd === null ? [] : [row.cwd])), warnings);
  return { events, undated, warnings, notRead };
}

/**
 * The project of a working directory: the main repository of its git worktree, else the repository it is in. A directory that no
 * longer exists keeps the project recorded for it while it existed (see collectUsage), so a removed worktree still belongs to it.
 */
export function projectOf(cwd: string): string {
  if (!existsSync(cwd)) {
    const registry = readRegistry() ?? {};
    let dir = physicalPath(cwd);
    for (;;) {
      if (Object.hasOwn(registry, dir)) return registry[dir];
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return repoOf(cwd).key;
}

// The Claude config directory, the Codex home and the config directory of each CLI team account; a directory is listed once.
// A configuration error is one warning, and the default directories are still read.
function sourceRoots(warnings: string[]): string[] {
  const roots = [getClaudeConfigDir(), codexHomeDirectory()];
  try {
    for (const account of loadConfig().team?.accounts ?? []) roots.push(account.key.dir);
  } catch (error) {
    warnings.push(`usage: team accounts are not read (${error instanceof Error ? error.message : String(error)})`);
  }
  return [...new Set(roots)];
}

// Claude transcripts (with subagents, listed for any date so the saved rows of old files stay known) and Codex rollouts, compressed or not.
async function listFiles(roots: string[], warnings: string[]): Promise<Listed[]> {
  const listed: Listed[] = [];
  for (const root of roots) {
    try {
      for (const { file } of await listTranscripts({ since: 0, claudeDir: root, codexDir: null, includeSubagents: true })) {
        listed.push({ file, kind: 'claude' });
      }
    } catch (error) {
      warnings.push(`usage: ${root} is not listed (${codeOf(error)})`);
    }
    for (const folder of ['sessions', 'archived_sessions']) {
      for (const file of rolloutFiles(join(root, folder), /^rollout-.*\.jsonl(\.zst)?$/)) {
        listed.push({ file, kind: file.endsWith('.zst') ? 'compressed' : 'codex' });
      }
    }
  }
  return listed;
}

// The identity of each listed file, sorted by name and then by path: the order in which a row written in two files is taken from the first.
// A Codex file name starts with its session's date, so the original of a copy comes before the copy.
async function statListed(listed: Listed[], warnings: string[]): Promise<Source[]> {
  const sources: Source[] = [];
  for (const entry of listed) {
    try {
      const { size, mtimeMs, dev, ino } = await stat(entry.file, { bigint: true });
      sources.push({ ...entry, size: Number(size), mtimeMs: Number(mtimeMs), dev: String(dev), ino: String(ino) });
    } catch (error) {
      unreadable(entry.file, error, warnings);
    }
  }
  return sources.sort((a, b) => {
    const byName = compareText(basename(a.file), basename(b.file));
    return byName !== 0 ? byName : compareText(a.file, b.file);
  });
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// A file reached by two paths (a hard link or a link to a directory) is one file. An inode of 0 means the file system has none.
function distinctFiles(sources: Source[]): Source[] {
  const seen = new Set<string>();
  return sources.filter((source) => {
    const id = source.ino !== '0' ? `${source.dev}:${source.ino}` : `path:${source.file}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

// The rows of one file: from the memory when the file is unchanged, else read and saved. A file that cannot be read gives no rows.
async function eventsOf(source: Source, warnings: string[]): Promise<UsageEvent[]> {
  const path = memoPath(source.file);
  const memo = await readMemo(path);
  if (memo && sameIdentity(memo, source)) return memo.events;
  let events: UsageEvent[];
  try {
    events = source.kind === 'codex' ? await readCodexUsage(source.file) : await readClaudeUsage(source.file);
  } catch (error) {
    unreadable(source.file, error, warnings);
    return [];
  }
  try {
    ensureDirSync(memoDir());
    const next: Memo = { size: source.size, mtimeMs: source.mtimeMs, dev: source.dev, ino: source.ino, events };
    atomicWriteJsonSync(path, next);
  } catch (error) {
    warnings.push(`usage: the memory of ${basename(source.file)} is not saved (${codeOf(error)})`);
  }
  return events;
}

// A row written again in a later file: Codex keeps the first row of a key; Claude keeps the copy with more output, the first on a tie.
function dedupe(rows: UsageEvent[]): UsageEvent[] {
  const byKey = new Map<string, UsageEvent>();
  for (const row of rows) {
    const kept = byKey.get(row.key);
    if (kept === undefined) byKey.set(row.key, row);
    else if (row.agent === 'claude' && row.output > kept.output) byKey.set(row.key, row);
  }
  return [...byKey.values()];
}

// A worktree that exists is recorded with its project, so the project still names it after the worktree is removed.
// The registry is read again just before it is written, so the entries saved meanwhile are kept, and a registry that cannot be read is not written over.
function recordWorktrees(cwds: string[], warnings: string[]): void {
  const found = new Map<string, string>();
  for (const cwd of new Set(cwds)) {
    if (!existsSync(cwd)) continue;
    const { root, key } = repoOf(cwd);
    if (root !== key) found.set(root, key);
  }
  if (found.size === 0) return;
  const registry = readRegistry();
  if (registry === null) {
    warnings.push('usage: the worktrees are not saved (the registry cannot be read)');
    return;
  }
  let changed = false;
  for (const [root, key] of found) {
    if (registry[root] === key) continue;
    registry[root] = key;
    changed = true;
  }
  if (!changed) return;
  try {
    ensureDirSync(memoDir());
    atomicWriteJsonSync(registryPath(), registry);
  } catch (error) {
    warnings.push(`usage: the worktrees are not saved (${codeOf(error)})`);
  }
}

// Memory files of files that are gone. A file that is only outside the window is still there, so its memory stays.
function pruneMemos(keep: Set<string>): void {
  const dir = memoDir();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === WORKTREES_FILE || !name.endsWith('.json') || keep.has(name)) continue;
    try {
      unlinkSync(join(dir, name));
    } catch {
      // Left for the next run.
    }
  }
}

async function readMemo(path: string): Promise<Memo | null> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
  return isMemo(value) ? value : null;
}

function isMemo(value: unknown): value is Memo {
  return value !== null && typeof value === 'object'
    && typeof (value as Memo).size === 'number'
    && typeof (value as Memo).mtimeMs === 'number'
    && typeof (value as Memo).dev === 'string'
    && typeof (value as Memo).ino === 'string'
    && Array.isArray((value as Memo).events);
}

function sameIdentity(memo: Identity, source: Identity): boolean {
  return memo.size === source.size && memo.mtimeMs === source.mtimeMs && memo.dev === source.dev && memo.ino === source.ino;
}

// The registry: empty when there is none, null when it exists but cannot be read or is not a registry.
function readRegistry(): Record<string, string> | null {
  let text: string;
  try {
    text = readFileSync(registryPath(), 'utf8');
  } catch (error) {
    return codeOf(error) === 'ENOENT' ? {} : null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

// The path with the links of its existing part resolved, as repoOf names directories; a missing tail stays as written.
function physicalPath(path: string): string {
  const absolute = resolve(path);
  let existing = absolute;
  const missing: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return absolute;
    missing.unshift(basename(existing));
    existing = parent;
  }
  return join(realpathSync(existing), ...missing);
}

// A file that vanished after it was listed is left out silently; any other failure is one warning.
function unreadable(file: string, error: unknown, warnings: string[]): void {
  if (codeOf(error) === 'ENOENT') return;
  warnings.push(`usage: ${basename(file)} is not read (${codeOf(error)})`);
}

function codeOf(error: unknown): string {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'unknown error';
}

function memoDir(): string {
  return getGlobalOmcStatePath('usage-report', 'v1');
}

function memoPath(file: string): string {
  return join(memoDir(), `${createHash('sha256').update(file).digest('hex')}.json`);
}

function registryPath(): string {
  return join(memoDir(), WORKTREES_FILE);
}
