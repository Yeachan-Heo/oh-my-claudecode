import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, type Dirent, type Stats } from 'node:fs';
import { basename, join } from 'node:path';

/** Most entries omcLocalEntries returns: the worktree report shows five and says "and more" at the sixth. */
const OMC_ENTRY_LIMIT = 6;

const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

/**
 * Build, cache and dependency names. A directory with one of them is skipped unless tracked files lie under it;
 * a file with one of them is skipped by its own name. See isCacheDir and isCacheFile.
 */
const SKIPPED_NAMES = new Set([
  'node_modules', 'dist', 'build', 'out', 'target', 'coverage', '.next', '.nuxt', '.turbo', '.cache',
  '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.gradle', '.tox', '.DS_Store',
]);
const SKIPPED_SUFFIXES = ['.log', '.tsbuildinfo', '.pyc'];
/** Skipped wherever it appears, tracked files or not. */
const NODE_MODULES = 'node_modules';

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
 * An ignored `.omc` entry goes through omcLocalEntries instead. Throws when git status or git ls-files fails.
 */
export function localOnlyFiles(copy: string, mainRepo: string): string[] {
  const found: string[] = [];
  let omcHasIgnored = false;
  const ignored = ignoredEntries(copy);
  const tracked = trackedDirectories(copy);
  for (const entry of ignored) {
    const rel = entry.endsWith('/') ? entry.slice(0, -1) : entry;
    if (rel === '.omc' || rel.startsWith('.omc/')) {
      omcHasIgnored = true;
      continue;
    }
    collectIgnored(copy, mainRepo, rel, tracked, found);
  }
  if (omcHasIgnored && !lstatOrNull(join(copy, '.omc'))?.isSymbolicLink()) {
    // Inside .omc only node_modules is skipped as a directory; the name list applies to files alone.
    const skip = (rel: string, entry: Dirent): boolean => {
      if (entry.isSymbolicLink()) return true;
      return entry.isDirectory() ? basename(rel) === NODE_MODULES : isCacheFile(entry.name);
    };
    found.push(...omcLocalEntries(join(copy, '.omc'), trackedOmcPaths(copy), skip));
  }
  return found;
}

/**
 * Paths whose changes `git status` does not show: skip-worktree (tag `S`, or `s` with assume-unchanged) and
 * assume-unchanged (a lowercase tag). A skip-worktree path that is not on disk is a sparse-checkout gap, not a change.
 * Throws when git ls-files fails.
 */
export function hiddenChanges(copy: string): string[] {
  const hidden: string[] = [];
  for (const record of git(copy, ['ls-files', '-v', '-z']).split('\0')) {
    // Each record is `<tag> <path>`; the path is not quoted with -z.
    const tag = record.charAt(0);
    const path = record.slice(2);
    const skipWorktree = tag === 'S' || tag === 's';
    if (!skipWorktree && !/^[a-z]$/.test(tag)) continue;
    if (skipWorktree && lstatOrNull(join(copy, path)) === null) continue;
    hidden.push(path);
  }
  return hidden;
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

function collectIgnored(copy: string, mainRepo: string, rel: string, tracked: ReadonlySet<string>, found: string[]): void {
  if (rel.split('/').includes(NODE_MODULES)) return;
  const copyFull = join(copy, rel);
  const stat = lstatOrNull(copyFull);
  // A path that cannot be read is kept unless its name marks cache output: it may hold work this check cannot see.
  if (stat === null) {
    if (!isCacheFile(basename(rel))) found.push(rel);
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    if (isCacheDir(rel, tracked)) return;
    const mainStat = lstatOrNull(join(mainRepo, rel));
    if (mainStat === null) {
      // Git may report a whole directory that the main repository lacks; it is local work only if a file in it is not cache output.
      if (holdsLocalFile(copy, rel, tracked)) found.push(rel);
      return;
    }
    if (!mainStat.isDirectory()) {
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
    for (const name of names.sort()) collectIgnored(copy, mainRepo, `${rel}/${name}`, tracked, found);
    return;
  }
  if (isCacheFile(basename(rel))) return;
  if (!stat.isFile() || differs(copyFull, join(mainRepo, rel))) found.push(rel);
}

/** True when the directory `rel` of the copy holds a file that is not cache output, or cannot be read. Symbolic links do not count. */
function holdsLocalFile(copy: string, rel: string, tracked: ReadonlySet<string>): boolean {
  let entries: Dirent[];
  try {
    entries = readdirSync(join(copy, rel), { withFileTypes: true });
  } catch {
    return true;
  }
  return entries.some((entry) => {
    if (entry.isSymbolicLink()) return false;
    const childRel = `${rel}/${entry.name}`;
    if (entry.isDirectory()) return !isCacheDir(childRel, tracked) && holdsLocalFile(copy, childRel, tracked);
    return !isCacheFile(entry.name);
  });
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

/** A directory is cache output when its name is in SKIPPED_NAMES and no tracked file lies under it; node_modules always is. */
function isCacheDir(rel: string, tracked: ReadonlySet<string>): boolean {
  const name = basename(rel);
  return name === NODE_MODULES || (SKIPPED_NAMES.has(name) && !tracked.has(rel));
}

/** A non-directory is cache output when its name is in SKIPPED_NAMES or it has a SKIPPED_SUFFIXES suffix. */
function isCacheFile(name: string): boolean {
  return SKIPPED_NAMES.has(name) || SKIPPED_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

/** Every directory that holds a tracked path of the copy, with `/` separators. Throws when git ls-files fails. */
function trackedDirectories(copy: string): Set<string> {
  const dirs = new Set<string>();
  for (const path of git(copy, ['ls-files', '-z']).split('\0')) {
    for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) {
      dirs.add(path.slice(0, slash));
    }
  }
  return dirs;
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
