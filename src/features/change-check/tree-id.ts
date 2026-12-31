/**
 * Content id of a whole repository: the sha256 of one `mode path blob` line per tracked and untracked file, read from the
 * index and the worktree. Nothing is written to the object store, and the id does not depend on commits or on what is
 * staged, so a check that passed before `git add` still matches after `git add` and after `git commit`.
 * A state that cannot be named exactly (a conflict, a submodule, a symbolic link, a file name with a line break, a nested
 * repository) gives null, which means no memory of a pass.
 */

import { spawnSync } from 'node:child_process';
import { lstatSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '../../lib/stable-hash.js';

/** The time one tree id may take. All git calls of one id share it. */
const TREE_ID_BUDGET_MS = 10_000;
const GIT_MAX_BUFFER_BYTES = 256 * 1024 * 1024;
/** One record of `git ls-files --stage -v -z`: tag, mode, blob, stage and path. */
const INDEX_RECORD = /^(\S) (\d{6}) ([0-9a-f]+) (\d)\t([\s\S]*)$/;
// Links (120000) and submodules (160000) are not plain files, so an entry with another mode cannot be named.
const PLAIN_MODES = new Set(['100644', '100755']);
const LINE_BREAK = /\n/;
const HEX = /^[0-9a-f]+$/;
/** Variables that point git at another repository or object store. A git hook exports them for its own checkout. */
const REPOSITORY_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
];

interface TreeLine {
  path: string;
  mode: string;
  blob: string;
}

/**
 * Runs git in `cwd` and returns its standard output as text. Throws when git cannot run, fails, does not finish within the
 * time limit, or prints a name that is not UTF-8.
 */
export function gitText(
  cwd: string,
  args: readonly string[],
  options: { input?: string; timeoutMs?: number } = {},
): string {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const key of REPOSITORY_ENV) delete env[key];
  // No encoding option: stdout is a Buffer, and a string input is written as UTF-8. 'buffer' is not an encoding name,
  // so Node rejects it as soon as there is a string input.
  const result = spawnSync('git', [...args], {
    cwd,
    env,
    input: options.input,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: options.timeoutMs ?? TREE_ID_BUDGET_MS,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args[0]} exited with ${result.status}`);
  const text = result.stdout.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(result.stdout)) throw new Error(`git ${args[0]} printed text that is not UTF-8`);
  return text;
}

/** The NUL-terminated records of a `-z` listing. */
export function nulRecords(text: string): string[] {
  return text.split('\0').filter((record) => record !== '');
}

/**
 * Hex sha256 that identifies the content of the repository at `root`, or null when that content cannot be named exactly
 * or the id cannot be computed within its time budget. Any error gives null.
 */
export function treeId(root: string): string | null {
  try {
    return computeTreeId(root);
  } catch {
    return null;
  }
}

function computeTreeId(root: string): string {
  const deadline = Date.now() + TREE_ID_BUDGET_MS;
  const top = gitText(root, ['rev-parse', '--show-toplevel'], { timeoutMs: remainingMs(deadline) }).replace(/\r?\n$/, '');
  const git = (args: readonly string[], input?: string): string =>
    gitText(top, args, { input, timeoutMs: remainingMs(deadline) });
  const trustExecBit = git(['config', '--get', '--type=bool', '--default=true', 'core.filemode']).trim() === 'true';

  const indexed = new Map<string, { mode: string; blob: string }>();
  for (const record of nulRecords(git(['ls-files', '--stage', '-v', '-z']))) {
    const match = INDEX_RECORD.exec(record);
    if (match === null) throw new Error('unrecognised index record');
    const [, tag, mode, blob, stage, path] = match;
    // Lowercase or S tags mark assume-unchanged and skip-worktree entries; stage 0 is the only merged stage.
    if (tag !== 'H' || stage !== '0' || !PLAIN_MODES.has(mode)) throw new Error(`index entry cannot be named: ${path}`);
    if (!isOmcPath(path)) indexed.set(path, { mode, blob });
  }

  const changed = new Set(nulRecords(git(['diff-files', '--name-only', '-z'])).filter((path) => !isOmcPath(path)));
  const untracked = nulRecords(git(['ls-files', '--others', '--exclude-standard', '-z'])).filter((path) => !isOmcPath(path));

  const lines: TreeLine[] = [];
  for (const [path, file] of indexed) {
    if (!changed.has(path)) lines.push({ path, mode: file.mode, blob: file.blob });
  }

  const hashed: { path: string; mode: string }[] = [];
  for (const path of changed) {
    const stat = lstatIfPresent(join(top, path));
    // A file removed from the worktree is no longer part of the repository content.
    if (stat === undefined) continue;
    const worktreeMode = fileMode(path, stat);
    const entry = indexed.get(path);
    if (entry === undefined) throw new Error(`changed file is not in the index: ${path}`);
    // With core.filemode=false git keeps the index mode, so a mode seen in the worktree is not a change.
    hashed.push({ path, mode: trustExecBit ? worktreeMode : entry.mode });
  }
  for (const path of untracked) {
    const stat = lstatIfPresent(join(top, path));
    if (stat === undefined) throw new Error(`untracked file disappeared: ${path}`);
    const worktreeMode = fileMode(path, stat);
    // With core.filemode=false git adds a new file as 100644, whatever its worktree mode.
    hashed.push({ path, mode: trustExecBit ? worktreeMode : '100644' });
  }

  // A line break in a name would make two different trees produce the same text, and hash-object reads one name per line.
  if ([...lines, ...hashed].some((file) => LINE_BREAK.test(file.path))) throw new Error('a file name with a line break cannot be named');

  if (hashed.length > 0) {
    const output = git(['hash-object', '--stdin-paths'], hashed.map((file) => `${file.path}\n`).join(''));
    const blobs = output.split('\n').filter((blob) => blob !== '');
    if (blobs.length !== hashed.length || !blobs.every((blob) => HEX.test(blob))) {
      throw new Error('git hash-object did not return one blob per file');
    }
    hashed.forEach((file, index) => lines.push({ path: file.path, mode: file.mode, blob: blobs[index] }));
  }

  lines.sort((a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')));
  return sha256(lines.map((line) => `${line.mode} ${line.path} ${line.blob}\n`).join(''));
}

function isOmcPath(path: string): boolean {
  return path === '.omc' || path.startsWith('.omc/');
}

function remainingMs(deadline: number): number {
  const left = deadline - Date.now();
  if (left <= 0) throw new Error('tree id did not finish within its time budget');
  return left;
}

function lstatIfPresent(file: string): Stats | undefined {
  try {
    return lstatSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

/** The mode git stores for a worktree file: executable when the owner may execute it. Links and other files cannot be named. */
function fileMode(path: string, stat: Stats): string {
  if (!stat.isFile()) throw new Error(`not a regular file: ${path}`);
  return (stat.mode & 0o100) !== 0 ? '100755' : '100644';
}
