/**
 * Imports of Markdown memory files that the host keeps: the Claude Code auto memory of a project (`~/.claude/projects/<project>/memory`,
 * or the `autoMemoryDirectory` of the settings) and the watch roots (OMC_MEMORY_WATCH_ROOTS). The sources are only read. Nothing here
 * calls a model.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { encodeProjectPath } from '../../utils/encode-project-path.js';
import { globalWikiOf } from '../memory/global.js';
import { memoryWriteRefusal } from '../memory/write-gate.js';
import { type ImportItem, importText, importedVersions, isImported, normalizedDigest, storeImported } from './imported.js';

/** A watched file larger than this is skipped. */
export const WATCH_MAX_BYTES = 64 * 1024;

export interface ImportCounts {
  seen: number;
  written: number;
  unchanged: number;
  skipped: number;
  /** The files that would be stored by this run (dry run only). */
  wouldWrite: number;
}

interface MemoryFile {
  path: string;
  name: string;
  text: string;
  body: string;
}

const emptyCounts = (): ImportCounts => ({ seen: 0, written: 0, unchanged: 0, skipped: 0, wouldWrite: 0 });

/** The text of a memory file after its frontmatter, and its `name` field when it has one. */
function splitMemoryFile(raw: string): { name: string | null; body: string } {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!text.startsWith('---\n')) return { name: null, body: text.trim() };
  const end = text.indexOf('\n---\n', 3);
  if (end === -1) return { name: null, body: text.trim() };
  const header = text.slice(4, end);
  const match = /^name:\s*(.+)$/m.exec(header);
  const name = match ? match[1].trim().replace(/^["']|["']$/g, '') : null;
  return { name: name || null, body: text.slice(end + 5).trim() };
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** Expands a leading `~` in a settings path. */
function expandHome(path: string): string {
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
}

// The native realpath also expands the 8.3 short names of Windows, which the JS realpath keeps.
function realOrNull(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

/** The projects directory of the Claude configuration. */
export function claudeProjectsDir(): string {
  return join(getClaudeConfigDir(), 'projects');
}

/** The `autoMemoryDirectory` setting of the Claude configuration, or null. */
export function autoMemoryDirectorySetting(): string | null {
  const file = join(getClaudeConfigDir(), 'settings.json');
  if (!existsSync(file)) return null;
  try {
    const value = (JSON.parse(readFileSync(file, 'utf8')) as { autoMemoryDirectory?: unknown }).autoMemoryDirectory;
    return typeof value === 'string' && value.trim() !== '' ? resolve(expandHome(value.trim())) : null;
  } catch {
    return null;
  }
}

/**
 * The auto memory directory of a project: under the encoded name of the root as given or of its real path, whichever already holds
 * a directory. Claude Code names the project by its working directory, which a symbolic link or a short name may spell otherwise.
 */
export function autoMemoryDirOf(projectRoot: string): string {
  const spellings = [...new Set([resolve(projectRoot), realOrNull(projectRoot) ?? resolve(projectRoot)])];
  const dirs = spellings.map((path) => join(claudeProjectsDir(), encodeProjectPath(path), 'memory'));
  return dirs.find((dir) => existsSync(dir)) ?? dirs[0];
}

/**
 * The root of the main checkout that a worktree belongs to: the parent of the common git directory, which every worktree shares.
 * Outside a repository, and in a repository whose common directory is not a `.git` directory (a submodule, a bare repository), it is the project root.
 */
function mainCheckoutRootOf(projectRoot: string): string {
  const result = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: projectRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  if (result.error || result.status !== 0) return projectRoot;
  const commonDir = result.stdout.trim();
  if (basename(commonDir) !== '.git') return projectRoot;
  const main = dirname(commonDir);
  // The main checkout reached through a symbolic link keeps the project root as it was given.
  return realOrNull(main) === realOrNull(projectRoot) ? projectRoot : main;
}

/**
 * Checks a source directory: its real path must lie in the projects directory or be the `autoMemoryDirectory`. A link that leads out
 * is refused.
 */
export function checkAutoMemorySource(source: string): string {
  const real = realOrNull(source);
  if (real === null || !statSync(real).isDirectory()) throw new Error(`source is not a directory: ${source}`);
  // realpath('') is the current directory, so an unset setting must not become a root.
  const setting = autoMemoryDirectorySetting();
  const roots = [claudeProjectsDir(), ...(setting === null ? [] : [setting])]
    .map(realOrNull)
    .filter((root): root is string => root !== null);
  const inside = roots.some((root) => real === root || real.startsWith(`${root}${sep}`));
  if (!inside) throw new Error(`source is outside the projects directory and the autoMemoryDirectory: ${source}`);
  // The imported files are identified by their path as the JS realpath spells it, so that a repeated import finds them.
  return realpathSync(source);
}

/** The Markdown files of a memory directory, without MEMORY.md, hidden names and links. */
function memoryFilesIn(dir: string): { files: MemoryFile[]; ignoredIndex: boolean } {
  const files: MemoryFile[] = [];
  let ignoredIndex = false;
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.md') || name.startsWith('.')) continue;
    if (name === 'MEMORY.md') {
      ignoredIndex = true;
      continue;
    }
    const path = join(dir, name);
    if (!isRegularFile(path)) continue;
    const text = importText(readFileSync(path, 'utf8'));
    const { name: title, body } = splitMemoryFile(text);
    files.push({ path, name: title ?? basename(name, '.md'), text, body });
  }
  return { files, ignoredIndex };
}

/**
 * The auto memory directories to import: the source given (refused with an error), the settings directory, or the project directory.
 * With `all`, every project's directory is checked the same way; a directory that fails the check is listed as refused and skipped.
 */
function sourcesFor(projectRoot: string, source: string | undefined, all: boolean): { dirs: string[]; refused: string[] } {
  if (source !== undefined) return { dirs: [checkAutoMemorySource(resolve(source))], refused: [] };
  if (all) {
    const dirs: string[] = [];
    const refused: string[] = [];
    const projects = claudeProjectsDir();
    if (!existsSync(projects)) return { dirs, refused };
    for (const entry of readdirSync(projects).sort()) {
      const dir = join(projects, entry, 'memory');
      if (!existsSync(dir)) continue;
      try {
        dirs.push(checkAutoMemorySource(dir));
      } catch {
        refused.push(dir);
      }
    }
    return { dirs, refused };
  }
  const setting = autoMemoryDirectorySetting();
  if (setting !== null && existsSync(setting)) return { dirs: [checkAutoMemorySource(setting)], refused: [] };
  const own = autoMemoryDirOf(mainCheckoutRootOf(projectRoot));
  return { dirs: existsSync(own) ? [checkAutoMemorySource(own)] : [], refused: [] };
}

/** A note the import would store. `stale` when the target already holds an earlier version of the same source. */
export interface PendingNote {
  path: string;
  stale: boolean;
}

export interface ClaudeAutoOptions {
  projectRoot: string;
  source?: string;
  all?: boolean;
  /** Store into the global library instead of the project's wiki. */
  global?: boolean;
  dryRun?: boolean;
}

/**
 * Imports the Claude auto memory files as reference pages tagged `imported` and `claude-auto`. A file whose normalised text was
 * imported before is skipped. A dry run reports what would be stored and writes nothing. With `global` the pages go to the global
 * library; the state keeps the path and the sum of each note.
 */
export function importClaudeAutoMemory(options: ClaudeAutoOptions): ImportCounts & { ignoredIndex: boolean; refusedSources: string[]; pending: PendingNote[] } {
  const target = options.global === true ? globalWikiOf(options.projectRoot) : options.projectRoot;
  const counts = { ...emptyCounts(), ignoredIndex: false, refusedSources: [] as string[], pending: [] as PendingNote[] };
  const items: ImportItem[] = [];
  const known = importedVersions(target, 'claude-auto');
  const sources = sourcesFor(options.projectRoot, options.source, options.all === true);
  counts.refusedSources = sources.refused;
  for (const dir of sources.dirs) {
    const { files, ignoredIndex } = memoryFilesIn(dir);
    if (ignoredIndex) counts.ignoredIndex = true;
    for (const file of files) {
      counts.seen++;
      if (file.body === '') {
        counts.skipped++;
        continue;
      }
      const item: ImportItem = {
        key: normalizedDigest(file.text),
        title: file.name,
        tags: ['imported', 'claude-auto'],
        content: file.body,
        source: `import:claude-auto:${normalizedDigest(file.path).slice(0, 12)}`,
        path: file.path,
      };
      if (isImported(known, item)) {
        counts.unchanged++;
        continue;
      }
      items.push(item);
      counts.pending.push({ path: file.path, stale: known.has(item.source) });
    }
  }
  if (options.dryRun === true) {
    counts.wouldWrite = items.length;
    return counts;
  }
  // Refused in an off-record session, as every memory write is, before anything is stored.
  const refusal = memoryWriteRefusal();
  if (refusal !== null) throw new Error(refusal);
  const stored = storeImported(target, 'claude-auto', items);
  counts.written = stored.written;
  return counts;
}

/** The watch roots of OMC_MEMORY_WATCH_ROOTS: absolute directories separated by commas, the format of the memory bridge and of docs/HOOKS.md. */
export function watchRootsFromEnv(env: NodeJS.ProcessEnv): string[] {
  return String(env.OMC_MEMORY_WATCH_ROOTS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '' && isAbsolute(entry));
}

export interface WatchImportOptions {
  projectRoot: string;
  roots: string[];
  dryRun?: boolean;
}

/**
 * Imports the Markdown files of the watch roots, read only. Hidden names, links and files over 64 KiB are skipped. A changed file is
 * stored again as a new version of its page; a removed file leaves its page in place.
 */
export function importWatchRoots(options: WatchImportOptions): ImportCounts & { skippedRules: number } {
  const counts = { ...emptyCounts(), skippedRules: 0 };
  const items: ImportItem[] = [];
  const known = importedVersions(options.projectRoot, 'watch');
  for (const root of options.roots) {
    if (!existsSync(root) || !statSync(root).isDirectory()) continue;
    for (const name of readdirSync(root).sort()) {
      const path = join(root, name);
      if (!name.endsWith('.md') || name.startsWith('.')) continue;
      const info = lstatSync(path);
      if (!info.isFile() || info.size > WATCH_MAX_BYTES) {
        counts.skippedRules++;
        continue;
      }
      counts.seen++;
      const text = importText(readFileSync(path, 'utf8'));
      const { body } = splitMemoryFile(text);
      if (body === '') {
        counts.skipped++;
        continue;
      }
      const item: ImportItem = {
        key: normalizedDigest(`${path}\n${text}`),
        title: `watch: ${basename(name, '.md')}`,
        tags: ['imported', 'watch'],
        content: body,
        source: `import:watch:${normalizedDigest(path).slice(0, 12)}`,
      };
      if (isImported(known, item)) {
        counts.unchanged++;
        continue;
      }
      items.push(item);
    }
  }
  if (options.dryRun === true) {
    counts.wouldWrite = items.length;
    return counts;
  }
  const stored = storeImported(options.projectRoot, 'watch', items);
  counts.written = stored.written;
  return counts;
}
