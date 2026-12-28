/**
 * Review plan for `omc review plan`: splits a change into review units of about 300 changed lines, leaves out the files
 * that cannot hold reviewable content, computes the wrapper signal that gates the 1e angle, and, when asked, says whether
 * the change is too large for one reader and how many extra passes its units would take.
 *
 * The unit split follows the triage template of zeroshot (MIT, native_v2_templates/code_review/triage.md): a unit keeps an
 * implementation with its test, and the rest is grouped by directory. The wrapper vocabulary and the substring match
 * follow packages/cli/src/commands/review/lib/diff-plan.ts of qwen-code (Apache-2.0).
 */

import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { join, posix } from 'node:path';

export const UNIT_LINE_TARGET = 300;
export const DEFAULT_MAX_UNITS = 6;
/** Provisional: a change with this many included files is too large for one reader. */
const SUGGEST_UNITS_FILE_LIMIT = 30;
/** Provisional: a change with this many changed lines in its included files is too large for one reader. */
const SUGGEST_UNITS_LINE_LIMIT = 1500;

const WRAPPER_SIGNAL_RE = /(wrapper|proxy|decorator|adapter|delegate|facade|cached|caching)/i;
const LOCKFILES = new Set([
  'bun.lock',
  'bun.lockb',
  'Cargo.lock',
  'composer.lock',
  'Gemfile.lock',
  'go.sum',
  'npm-shrinkwrap.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'poetry.lock',
  'uv.lock',
  'yarn.lock',
]);
const VENDORED_SEGMENTS = new Set(['node_modules', 'third_party', 'vendor', 'vendored']);
const GENERATED_MARKER = '@generated';
const GENERATED_HEADER_LINES = 5;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
/** An untracked file above this size is not read whole; it is excluded as unreadable. */
const UNTRACKED_READ_LIMIT = 1024 * 1024;

/**
 * `unreadable`: a directory (a nested repository), a file that cannot be read, or an untracked file over the read limit.
 * `omc-state`: a path with a `.omc` segment, except the skills under `.omc/skills`.
 */
export type ExclusionReason = 'lockfile' | 'binary' | 'generated' | 'vendored' | 'unreadable' | 'omc-state';

/**
 * One changed file with the facts the plan needs. `added` and `removed` count lines; `addedLines` is the added text.
 * `unreadable` is set when the file has no text that the plan can read.
 */
export interface ChangedFile {
  path: string;
  added: number;
  removed: number;
  binary: boolean;
  generated: boolean;
  addedLines: string[];
  unreadable?: boolean;
}

export interface ReviewUnit {
  name: string;
  files: string[];
  changedLines: number;
}

export interface ExcludedFile {
  path: string;
  reason: ExclusionReason;
}

export interface ReviewPlan {
  head: string;
  units: ReviewUnit[];
  excluded: ExcludedFile[];
  /** Included files that no unit holds. Empty by construction; a check that the split lost nothing. */
  uncovered: string[];
  /** True when a reviewed file's path or added line matches the wrapper vocabulary. */
  wrapperSignal: boolean;
  /** Set only when the suggestion is asked for: true when the change is too large for one reader. */
  suggestUnits?: boolean;
  /** Set only when the suggestion is asked for: the passes that unit mode adds (units × 2), 0 when not suggested. */
  extraPasses?: number;
}

export function exclusionReason(file: ChangedFile): ExclusionReason | undefined {
  if (LOCKFILES.has(posix.basename(file.path))) return 'lockfile';
  if (file.binary) return 'binary';
  if (file.unreadable) return 'unreadable';
  if (file.generated) return 'generated';
  if (file.path.split('/').some((segment) => VENDORED_SEGMENTS.has(segment))) return 'vendored';
  const segments = file.path.split('/');
  if (segments.some((segment, index) => segment === '.omc' && segments[index + 1] !== 'skills')) return 'omc-state';
  return undefined;
}

/** `a.test.ts` and `a.ts` share the key `a`, so a test stays in the unit of its implementation. */
function pairKey(path: string): string {
  return path.replace(/\.(test|spec)(\.[^./]+)$/, '$2').replace(/\.[^./]+$/, '');
}

interface Chunk {
  dir: string;
  files: string[];
  changedLines: number;
}

function groupChunks(files: ChangedFile[]): Chunk[] {
  const byKey = new Map<string, Chunk>();
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const key = pairKey(file.path);
    let chunk = byKey.get(key);
    if (chunk === undefined) {
      chunk = { dir: posix.dirname(key), files: [], changedLines: 0 };
      byKey.set(key, chunk);
    }
    chunk.files.push(file.path);
    chunk.changedLines += file.added + file.removed;
  }
  // Array.prototype.sort is stable, so chunks keep their path order inside one directory.
  return [...byKey.values()].sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
}

function packUnits(chunks: Chunk[]): Chunk[] {
  const units: Chunk[] = [];
  let current: Chunk | undefined;
  for (const chunk of chunks) {
    const startsNew =
      current === undefined ||
      current.dir !== chunk.dir ||
      (current.changedLines > 0 && current.changedLines + chunk.changedLines > UNIT_LINE_TARGET);
    if (startsNew) {
      current = { dir: chunk.dir, files: [], changedLines: 0 };
      units.push(current);
    }
    current?.files.push(...chunk.files);
    if (current !== undefined) current.changedLines += chunk.changedLines;
  }
  return units;
}

function mergeSmallestAdjacent(units: Chunk[]): void {
  let best = 0;
  let bestSum = Number.POSITIVE_INFINITY;
  for (let index = 0; index + 1 < units.length; index++) {
    const sum = units[index].changedLines + units[index + 1].changedLines;
    if (sum < bestSum) {
      bestSum = sum;
      best = index;
    }
  }
  const [next] = units.splice(best + 1, 1);
  units[best].files.push(...next.files);
  units[best].changedLines += next.changedLines;
}

/**
 * Pure planner: decides exclusions, units and the wrapper signal from the facts of each changed file. With `suggestUnits`,
 * it also says whether the included files are too many or too many lines for one reader, and adds the extra passes.
 */
export function planReview(
  head: string,
  files: ChangedFile[],
  maxUnits: number = DEFAULT_MAX_UNITS,
  suggestUnits: boolean = false,
): ReviewPlan {
  if (!Number.isInteger(maxUnits) || maxUnits < 1) throw new RangeError('maxUnits must be a positive whole number');

  const excluded: ExcludedFile[] = [];
  const included: ChangedFile[] = [];
  for (const file of files) {
    const reason = exclusionReason(file);
    if (reason === undefined) included.push(file);
    else excluded.push({ path: file.path, reason });
  }

  const units = packUnits(groupChunks(included));
  while (units.length > maxUnits) mergeSmallestAdjacent(units);

  const named: ReviewUnit[] = units.map((unit, index) => ({
    name: `unit-${index + 1}`,
    files: [...unit.files].sort(),
    changedLines: unit.changedLines,
  }));
  const placed = new Set(named.flatMap((unit) => unit.files));
  const uncovered = included.map((file) => file.path).filter((path) => !placed.has(path));
  const wrapperSignal = included.some(
    (file) => WRAPPER_SIGNAL_RE.test(file.path) || file.addedLines.some((line) => WRAPPER_SIGNAL_RE.test(line)),
  );

  const plan: ReviewPlan = { head, units: named, excluded, uncovered, wrapperSignal };
  if (!suggestUnits) return plan;
  const changedLines = included.reduce((sum, file) => sum + file.added + file.removed, 0);
  const suggested = included.length >= SUGGEST_UNITS_FILE_LIMIT || changedLines >= SUGGEST_UNITS_LINE_LIMIT;
  return { ...plan, suggestUnits: suggested, extraPasses: suggested ? named.length * 2 : 0 };
}

export interface ReadReviewPlanOptions {
  cwd: string;
  /**
   * Revision that the change starts from: the change is the diff from its merge-base with HEAD, working tree included.
   * `HEAD` reviews the uncommitted change, untracked files included.
   */
  base: string;
  maxUnits: number;
  /** Adds the unit suggestion to the plan (see `planReview`). Off by default. */
  suggestUnits?: boolean;
}

/** A base that starts with a dash would be read by git as an option, so it is refused before any git call. */
export function validateBase(base: string): void {
  if (base.length === 0 || base.startsWith('-') || /[\0\r\n]/.test(base)) {
    throw new Error(`base ${JSON.stringify(base)}: expected a git revision that does not start with a dash`);
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: GIT_MAX_BUFFER, windowsHide: true });
}

interface NumstatRow {
  path: string;
  added: number;
  removed: number;
  binary: boolean;
}

/** Parses `git diff --numstat -z --no-renames`: one `added<TAB>removed<TAB>path<NUL>` record per file; `-` counts a binary. */
function parseNumstat(text: string): NumstatRow[] {
  const rows: NumstatRow[] = [];
  for (const record of text.split('\0')) {
    if (record === '') continue;
    const first = record.indexOf('\t');
    const second = record.indexOf('\t', first + 1);
    const addedText = record.slice(0, first);
    const removedText = record.slice(first + 1, second);
    const binary = addedText === '-';
    rows.push({
      path: record.slice(second + 1),
      added: binary ? 0 : Number(addedText),
      removed: binary ? 0 : Number(removedText),
      binary,
    });
  }
  return rows;
}

/**
 * Added lines of one tracked file against `base`, read from its own patch. The path is a literal pathspec, so a name with
 * glob characters matches only that file, and no header of the patch is parsed: prefixes, quoting and colour do not matter.
 */
function addedLinesOf(root: string, base: string, path: string): string[] {
  const patch = git(root, [
    'diff',
    '-U0',
    '--no-renames',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    base,
    '--',
    `:(literal)${path}`,
  ]);
  const added: string[] = [];
  let inHunk = false;
  for (const line of patch.split('\n')) {
    if (!inHunk) {
      inHunk = line.startsWith('@@');
      continue;
    }
    if (line.startsWith('+')) added.push(line.slice(1));
  }
  return added;
}

function hasGeneratedMarker(file: string): boolean {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return false; // a deleted file has no current content to mark
  }
  return text.split('\n', GENERATED_HEADER_LINES).some((line) => line.includes(GENERATED_MARKER));
}

/** A changed file that the plan cannot read as text: it is excluded with the reason `unreadable`. */
function unreadableFile(path: string): ChangedFile {
  return { path, added: 0, removed: 0, binary: false, generated: false, addedLines: [], unreadable: true };
}

function readUntrackedFile(root: string, path: string): ChangedFile {
  const full = join(root, path);
  const stat = lstatSync(full);
  const isLink = stat.isSymbolicLink();
  if (stat.isDirectory() || (!isLink && stat.size > UNTRACKED_READ_LIMIT)) return unreadableFile(path);
  // A symlink is hashed as its target path, so its target is read as the content and never followed.
  const content = isLink ? Buffer.from(readlinkSync(full)) : readFileSync(full);
  const binary = content.includes(0);
  const text = binary ? '' : content.toString('utf8');
  const lines = text === '' ? [] : text.replace(/\n$/, '').split('\n');
  return {
    path,
    added: binary ? 0 : lines.length,
    removed: 0,
    binary,
    generated: !binary && !isLink && hasGeneratedMarker(full),
    addedLines: binary ? [] : lines,
  };
}

/**
 * `git diff` does not list untracked files, so each one not ignored is read as a new file: every line counts as added.
 * Paths come from the repository root, as the paths of the tracked diff do, whatever the working directory. An entry
 * that cannot be read (a nested repository is listed as a directory) is excluded, so it never fails the whole plan.
 */
function readUntracked(root: string): ChangedFile[] {
  return git(root, ['ls-files', '--others', '--exclude-standard', '-z'])
    .split('\0')
    .filter((path) => path !== '')
    .map((path) => {
      try {
        return readUntrackedFile(root, path);
      } catch {
        return unreadableFile(path);
      }
    });
}

/** Reads the change against `base` in the repository at `cwd` and plans its review. */
export function readReviewPlan(options: ReadReviewPlanOptions): ReviewPlan {
  validateBase(options.base);
  const root = git(options.cwd, ['rev-parse', '--show-toplevel']).trim();
  const head = git(options.cwd, ['rev-parse', 'HEAD']).trim();
  // The change starts at the merge-base, so the commits that the base gained after the branch point stay out of the plan.
  const start = git(options.cwd, ['merge-base', options.base, 'HEAD']).trim();
  // Run from the root with --no-relative: diff.relative would otherwise cut the change down to the working subdirectory.
  const numstat = git(root, ['diff', '--numstat', '-z', '--no-relative', '--no-renames', start, '--']);

  const tracked: ChangedFile[] = parseNumstat(numstat).map((row) => ({
    path: row.path,
    added: row.added,
    removed: row.removed,
    binary: row.binary,
    generated: !row.binary && hasGeneratedMarker(join(root, row.path)),
    addedLines: row.binary ? [] : addedLinesOf(root, start, row.path),
  }));
  return planReview(head, [...tracked, ...readUntracked(root)], options.maxUnits, options.suggestUnits);
}
