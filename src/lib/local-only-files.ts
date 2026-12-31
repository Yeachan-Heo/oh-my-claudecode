import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, type Dirent, type Stats } from 'node:fs';
import { basename, join } from 'node:path';

/** Most entries omcLocalEntries returns: the worktree report shows five and says "and more" at the sixth. */
const OMC_ENTRY_LIMIT = 6;

const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

/** Build, cache and dependency names: a path containing one of them at any level is never local work. */
const SKIPPED_NAMES = new Set([
  'node_modules', 'dist', 'build', 'out', 'target', 'coverage', '.next', '.nuxt', '.turbo', '.cache',
  '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.gradle', '.tox', '.DS_Store',
]);
const SKIPPED_SUFFIXES = ['.log', '.tsbuildinfo', '.pyc'];

/** Directories under `state/` that hold work; their files are returned, the rest of `state/` is not. */
const STATE_KEPT_DIRS = ['state/board/tasks', 'state/memory-sync/conflicts'];

/**
 * Paths under `omcDir`, written as `<omc dir name>/<path>` with `/` separators, that cannot be rebuilt
 * from the repository. Walks the tree without following links and returns files and links, never directories.
 * Stops after OMC_ENTRY_LIMIT entries. Paths in `tracked` are skipped before they are counted, and so are
 * entries that `skip` rejects: a rejected directory is not entered. `skip` receives the path relative to `omcDir`
 * and the entry itself; by default nothing is rejected.
 */
export function omcLocalEntries(
  omcDir: string,
  tracked: ReadonlySet<string> = new Set(),
  skip: (rel: string, entry: Dirent) => boolean = () => false,
): string[] {
  const base = basename(omcDir);
  const root = lstatOrNull(omcDir);
  if (root === null) return [];
  if (root.isSymbolicLink()) return [base];
  const out: string[] = [];
  scanOmcDir(omcDir, base, '', tracked, skip, out);
  return out;
}

function scanOmcDir(
  omcDir: string,
  base: string,
  rel: string,
  tracked: ReadonlySet<string>,
  skip: (rel: string, entry: Dirent) => boolean,
  out: string[],
): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(join(omcDir, rel), { withFileTypes: true });
  } catch {
    out.push(rel === '' ? base : `${base}/${rel}`);
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (out.length >= OMC_ENTRY_LIMIT) return;
    const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (skip(childRel, entry)) continue;
    if (entry.isDirectory()) {
      if (omcDirectoryDescends(childRel)) scanOmcDir(omcDir, base, childRel, tracked, skip, out);
      continue;
    }
    const childPath = `${base}/${childRel}`;
    if (tracked.has(childPath)) continue;
    if (!omcFileIsReturned(childRel, join(omcDir, childRel))) continue;
    out.push(childPath);
  }
}

function omcDirectoryDescends(rel: string): boolean {
  if (rel === 'logs' || rel === 'sessions') return false;
  if (rel === 'state' || rel.startsWith('state/')) return stateDirectoryMayHoldKept(rel);
  return true;
}

function omcFileIsReturned(rel: string, full: string): boolean {
  if (rel === 'project-path.json') return false;
  if (rel === 'project-memory.json') return projectMemoryHasContent(full);
  if (rel === 'state' || rel.startsWith('state/')) return stateFileIsKept(rel);
  return true;
}

function stateDirectoryMayHoldKept(rel: string): boolean {
  if (rel === 'state' || rel === 'state/team' || rel === 'state/sessions') return true;
  if (rel === 'state/board' || rel === 'state/memory-sync') return true;
  if (/^state\/(team|sessions)\/[^/]+$/.test(rel)) return true;
  return STATE_KEPT_DIRS.some((dir) => rel === dir || rel.startsWith(`${dir}/`));
}

function stateFileIsKept(rel: string): boolean {
  if (rel === 'state/prd.json') return true;
  if (/^state\/team\/[^/]+\/config\.json$/.test(rel)) return true;
  if (/^state\/sessions\/[^/]+\/prd\.json$/.test(rel)) return true;
  if (/^state\/decision-trail-[^/]*\.tsv$/.test(rel)) return true;
  return STATE_KEPT_DIRS.some((dir) => rel.startsWith(`${dir}/`));
}

/** project-memory.json holds work only when it has user directives or a manual note; an unreadable file is kept. */
function projectMemoryHasContent(file: string): boolean {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return true;
  }
  if (!isRecord(data)) return true;
  return (
    hasItems(data.userDirectives, () => true) ||
    hasItems(data.customNotes, (note) => isRecord(note) && note.source === 'manual')
  );
}

function hasItems(value: unknown, keep: (item: unknown) => boolean): boolean {
  if (value === undefined || value === null) return false;
  return Array.isArray(value) ? value.some(keep) : true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/**
 * Ignored entries of `copy` that are not in `mainRepo` under the same path or differ from it in bytes.
 * An ignored `.omc` entry goes through omcLocalEntries instead. Throws when git status fails.
 */
export function localOnlyFiles(copy: string, mainRepo: string): string[] {
  const found: string[] = [];
  let omcHasIgnored = false;
  for (const entry of ignoredEntries(copy)) {
    const rel = entry.endsWith('/') ? entry.slice(0, -1) : entry;
    if (rel === '.omc' || rel.startsWith('.omc/')) {
      omcHasIgnored = true;
      continue;
    }
    collectIgnored(copy, mainRepo, rel, found);
  }
  if (omcHasIgnored && !lstatOrNull(join(copy, '.omc'))?.isSymbolicLink()) {
    const skip = (rel: string, entry: Dirent): boolean => isSkippedPath(rel) || entry.isSymbolicLink();
    found.push(...omcLocalEntries(join(copy, '.omc'), trackedOmcPaths(copy), skip));
  }
  return found;
}

/** Ignored paths from git status; a directory keeps its trailing slash. */
function ignoredEntries(copy: string): string[] {
  const records = git(copy, ['status', '--porcelain=v1', '-z', '--ignored=traditional', '--untracked-files=normal']).split('\0');
  const ignored: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record.length < 4) continue;
    const code = record.slice(0, 2);
    // A rename or copy record is followed by its original path as a separate field.
    if (/[RC]/.test(code)) i++;
    if (code === '!!') ignored.push(record.slice(3));
  }
  return ignored;
}

function collectIgnored(copy: string, mainRepo: string, rel: string, found: string[]): void {
  if (isSkippedPath(rel)) return;
  const copyFull = join(copy, rel);
  const stat = lstatOrNull(copyFull);
  // A path that cannot be read is kept: it may hold work this check cannot see.
  if (stat === null) {
    found.push(rel);
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    const mainStat = lstatOrNull(join(mainRepo, rel));
    if (mainStat === null || !mainStat.isDirectory()) {
      found.push(rel);
      return;
    }
    let names: string[];
    try {
      names = readdirSync(copyFull);
    } catch {
      found.push(rel);
      return;
    }
    for (const name of names.sort()) collectIgnored(copy, mainRepo, `${rel}/${name}`, found);
    return;
  }
  if (!stat.isFile() || differs(copyFull, join(mainRepo, rel))) found.push(rel);
}

function differs(copyFile: string, mainFile: string): boolean {
  const mainStat = lstatOrNull(mainFile);
  if (mainStat === null || !mainStat.isFile()) return true;
  try {
    return !readFileSync(copyFile).equals(readFileSync(mainFile));
  } catch {
    return true;
  }
}

function isSkippedPath(rel: string): boolean {
  return rel.split('/').some((segment) => SKIPPED_NAMES.has(segment) || SKIPPED_SUFFIXES.some((suffix) => segment.endsWith(suffix)));
}

/** Tracked `.omc` paths of the copy. Without them every `.omc` file counts as local, which keeps the copy. */
function trackedOmcPaths(copy: string): Set<string> {
  try {
    return new Set(git(copy, ['ls-files', '-z', '--', '.omc']).split('\0').filter((path) => path !== ''));
  } catch {
    return new Set();
  }
}

/** Every git call goes through here: argv array, no optional locks, no fsmonitor, 15 s limit. */
function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.fsmonitor=false', '--no-optional-locks', ...args], {
    cwd,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
