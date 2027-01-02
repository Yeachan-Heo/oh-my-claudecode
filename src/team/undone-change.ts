// Whether a leader has undone a change, judged from what a merge would do: a copy of the change in its history may have been reverted.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { editedLinesOf, editsBinary, editsSpaces, samePlace, wordlessEditsOf, wordsOf } from './line-edits.js';
import { blobHunksOf, hasEditedLineOf, linesSince, parseHunks, setsTheSame, takenBackSince, type Place } from './line-history.js';

const MAX_BUFFER = 256 * 1024 * 1024;

interface Side { mode: string; sha: string }

/** The mode Git gives for the side of a change that does not have the file. */
const NO_FILE = '000000';

/** A gitlink names a commit of another repository, not blob content in this one. */
export const GITLINK_MODE = '160000';

/** A symlink names its target path in its blob content. */
export const SYMLINK_MODE = '120000';

/** What merging a change again does: nothing, alter something without a conflict, or only conflict. */
export type RemergeResult = 'same' | 'altered' | 'conflict';

/** A merge without the merge drivers of the checkout: whether it alters anything, and the paths it leaves in conflict. */
interface PlainMerge { altered: boolean; conflicts: string[] }

export function git(cwd: string, ...args: string[]): Buffer {
  return execFileSync('git', args, { cwd, stdio: 'pipe', windowsHide: true, maxBuffer: MAX_BUFFER });
}

/** Paths that differ between two commits, each with its old and new side. Renames are a removal and an addition. */
export function changedPaths(repoRoot: string, from: string, to: string): Map<string, { from: Side; to: Side }> {
  const fields = git(
    repoRoot, 'diff-tree', '-r', '-z', '--raw', '--no-abbrev', '--no-renames', '--ignore-submodules=none', from, to,
  ).toString('utf-8').split('\0');
  const changes = new Map<string, { from: Side; to: Side }>();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [fromMode, toMode, fromSha, toSha] = fields[i]!.slice(1).split(' ');
    changes.set(fields[i + 1]!, { from: { mode: fromMode!, sha: fromSha! }, to: { mode: toMode!, sha: toSha! } });
  }
  return changes;
}

/** Merges the change into one text file of the leader. Binary content conflicts. */
function remergeFile(repoRoot: string, leader: string, base: string, changed: string): RemergeResult {
  const dir = mkdtempSync(join(tmpdir(), 'omc-undone-'));
  try {
    const ours = git(repoRoot, 'cat-file', 'blob', leader);
    writeFileSync(join(dir, 'ours'), ours);
    writeFileSync(join(dir, 'base'), git(repoRoot, 'cat-file', 'blob', base));
    writeFileSync(join(dir, 'theirs'), git(repoRoot, 'cat-file', 'blob', changed));
    try {
      return git(dir, 'merge-file', '-p', 'ours', 'base', 'theirs').equals(ours) ? 'same' : 'altered';
    } catch (err) {
      // The status is the number of conflicts, or 255 for content it cannot merge.
      if (typeof (err as { status?: unknown }).status === 'number') return 'conflict';
      throw err;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Merges files that have the same path on the leader. Used only when Git cannot merge without a checkout. */
function remergePaths(repoRoot: string, base: string, commit: string, leaderSha: string, ignored?: Set<string>): PlainMerge {
  const conflicts: string[] = [];
  const missing = changedPaths(repoRoot, leaderSha, commit);
  for (const [path, change] of changedPaths(repoRoot, base, commit)) {
    const leader = missing.get(path)?.from;
    if (!leader || ignored?.has(path)) continue;
    if (leader.mode === change.from.mode && (leader.sha === change.from.sha || change.to.mode !== change.from.mode
      && change.to.mode !== '000000')) return { altered: true, conflicts };
    const regular = [change.from, change.to, leader].every((side) => side.mode.startsWith('100'));
    const merged = regular ? remergeFile(repoRoot, leader.sha, change.from.sha, change.to.sha) : 'conflict';
    if (merged === 'altered') return { altered: true, conflicts };
    if (merged === 'conflict') conflicts.push(path);
  }
  return { altered: false, conflicts };
}

/**
 * Git's own merge of the change into the leader, so files that either side renamed are followed. It runs in an empty repository that only borrows the objects: attributes, merge drivers and settings of the
 * checkout do not count, and nothing is written to the team's repository. Undefined when Git is older than 2.38.
 */
function remergeTree(
  repoRoot: string, base: string, commit: string, leaderSha: string, ignored?: Set<string>,
): PlainMerge | undefined {
  const objects = resolve(repoRoot, git(repoRoot, 'rev-parse', '--git-path', 'objects').toString('utf-8').replace(/\r?\n$/, ''));
  const dir = mkdtempSync(join(tmpdir(), 'omc-undone-'));
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  for (const role of ['AUTHOR', 'COMMITTER']) {
    env[`GIT_${role}_NAME`] = 'omc';
    env[`GIT_${role}_EMAIL`] = 'omc@localhost';
  }
  // Named outright: with safe.bareRepository=explicit, Git refuses a bare repository it finds through the directory.
  env.GIT_DIR = dir;
  // The user's and the system's settings can name a default merge driver, which would settle a conflict unseen.
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_ATTR_NOSYSTEM = '1';
  const run = (...args: string[]): string => execFileSync('git', args, {
    cwd: dir, env, stdio: 'pipe', windowsHide: true, maxBuffer: MAX_BUFFER,
  }).toString('utf-8');
  try {
    run('init', '-q', '--bare', '--template=', `--object-format=${leaderSha.length === 64 ? 'sha256' : 'sha1'}`, '.');
    mkdirSync(join(dir, 'objects', 'info'), { recursive: true });
    writeFileSync(join(dir, 'objects', 'info', 'alternates'), `${objects}\n`);
    // Commits made here give the merge exactly this base; the option for that needs Git 2.40.
    const snapshot = (tree: string, ...parents: string[]): string => (
      run('commit-tree', `${tree}^{tree}`, ...parents.flatMap((parent) => ['-p', parent]), '-m', 'omc').trim()
    );
    const from = snapshot(run('rev-parse', '--verify', `${base}^{commit}`).trim());
    const ours = snapshot(leaderSha, from);
    const theirs = snapshot(commit, from);
    let merged: string;
    try {
      merged = run(
        '-c', 'core.attributesFile=', '-c', 'merge.renames=true', '-c', 'merge.directoryRenames=true',
        'merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', ours, theirs,
      );
    } catch (err) {
      const failure = err as { status?: unknown; stdout?: Buffer };
      // 1 means conflicts; an older Git does not know the options and prints its usage.
      if (failure.status === 129) return undefined;
      if (failure.status !== 1 || !failure.stdout) throw err;
      merged = failure.stdout.toString('utf-8');
    }
    const [tree, ...conflicts] = merged.split('\0').filter(Boolean);
    const conflicted = new Set(conflicts);
    const altered = run('diff-tree', '-r', '-z', '--name-only', '--no-renames', '--ignore-submodules=none', ours, tree!)
      .split('\0').some((path) => path !== '' && !conflicted.has(path) && !ignored?.has(path));
    return { altered, conflicts: conflicts.filter((path) => !ignored?.has(path)) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Whether a merge driver can settle a conflict in one of these paths without anyone noticing. `union` keeps the lines of
 * both sides, and nobody knows what a custom driver does, so both count. The attributes are those the real merge starts
 * with: the ones in the leader's tree, read through a temporary index, and those of the repository and the user.
 */
function driverSettles(repoRoot: string, paths: string[], leaderSha: string): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'omc-undone-'));
  const run = (args: string[], input?: string): string => execFileSync('git', ['-c', 'core.splitIndex=false', ...args], {
    cwd: repoRoot, env: { ...process.env, GIT_INDEX_FILE: join(dir, 'index') }, input, stdio: 'pipe', windowsHide: true, maxBuffer: MAX_BUFFER,
  }).toString('utf-8');
  try {
    run(['read-tree', leaderSha]);
    let fallback = 'text';
    try {
      fallback = run(['config', '--get', 'merge.default']).trim() || fallback;
    } catch (err) {
      if ((err as { status?: unknown }).status !== 1) throw err; // 1 means that it is not set.
    }
    const fields = run(['check-attr', '--cached', '-z', '--stdin', 'merge'], paths.map((path) => `${path}\0`).join('')).split('\0');
    for (let i = 2; i < fields.length; i += 3) {
      const driver = fields[i] === 'unspecified' ? fallback : fields[i]!;
      if (!['set', 'unset', 'text', 'binary'].includes(driver)) return true;
    }
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Merges the change `base..commit` into `ontoSha` again. `altered` means that something would come back without a
 * conflict; a file edited at the same lines conflicts in the real merge too, so it cannot come back unnoticed unless a
 * merge driver settles it.
 */
export function remerge(repoRoot: string, base: string, commit: string, ontoSha: string, ignored?: Set<string>): RemergeResult {
  const { altered, conflicts } = remergeTree(repoRoot, base, commit, ontoSha, ignored) ?? remergePaths(repoRoot, base, commit, ontoSha, ignored);
  if (altered) return 'altered';
  if (conflicts.length === 0) return 'same';
  return driverSettles(repoRoot, conflicts, ontoSha) ? 'altered' : 'conflict';
}

/**
 * The lines a diff adds, without surrounding space, as a list of files with their hunks. Binary files are read as text,
 * and a renamed file adds all its lines. Hunks with at most `gap` unchanged lines between them count as one.
 */
export function addedLines(repoRoot: string, from: string, to: string, gap = 0): string[][][] {
  return Array.from(addedByFile(repoRoot, from, to, gap).values());
}

type LinesByFile = Map<string, string[][]>;

/** addedLines() by Git's header line for the file, which is the same in both directions. Blank lines are left out unless `blank` is set. */
export function addedByFile(
  repoRoot: string, from: string, to: string, gap = 0, paths: string[] = [], blank = false,
): Map<string, string[][]> {
  const files = new Map<string, string[][]>();
  let hunks: string[][] = [];
  let inHunk = false;
  for (const line of git(
    repoRoot, '--literal-pathspecs', 'diff-tree', '-r', '-p', '--text', '--unified=0', `--inter-hunk-context=${gap}`, '--no-renames',
    '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=none', from, to, '--', ...paths,
  ).toString('utf-8').split('\n')) {
    if (line.startsWith('@@')) {
      inHunk = true;
      hunks.push([]);
    } else if (line.startsWith('diff ')) {
      inHunk = false;
      hunks = [];
      files.set(line, hunks);
    } else if (inHunk && line.startsWith('+') && (blank || line.trim() !== '+')) hunks.at(-1)!.push(line.slice(1).trim());
  }
  return files;
}

/** Shorter lines, such as `}` or `return;`, are in many files, so they count only where a change has no longer ones. */
const TELLING_LINE_LENGTH = 8;
export const isTelling = (line: string): boolean => line.length >= TELLING_LINE_LENGTH;

/** So many neighbouring lines show that work was moved. One line, such as `return null;`, can match by chance. */
const MOVED_RUN_LENGTH = 3;

/** Git splits a moved block where the new place already has one of its lines, such as an empty one or `}`. */
const MOVED_BLOCK_GAP = 3;

/** Git takes a search text as an argument, which has a limited size. */
const SEARCH_TEXT_LENGTH = 1000;

/** Whether a commit adds a file or a line, and does not only take something out. */
export const addsAnything = (repoRoot: string, commit: string): boolean => (
  Array.from(changedPaths(repoRoot, `${commit}^`, commit).values()).some(({ from, to }) => from.mode === NO_FILE && to.mode !== NO_FILE)
  || addedLines(repoRoot, `${commit}^`, commit).flat(2).length > 0
);

/** Whether the change `base..tip` adds, in any file, a line that one of these commits added. */
export function addsLinesOf(repoRoot: string, commits: string[], base: string, tip: string): boolean {
  const added = new Set(addedLines(repoRoot, base, tip).flat(2));
  return commits.some((commit) => {
    const lines = addedLines(repoRoot, `${commit}^`, commit).flat(2);
    return (lines.some(isTelling) ? lines.filter(isTelling) : lines).some((line) => added.has(line));
  });
}

function hasPath(repoRoot: string, commit: string, path: string): boolean {
  return git(repoRoot, '--literal-pathspecs', 'ls-tree', '-z', '--full-tree', '--name-only', commit, '--', path).length > 0;
}

/** The entry of this path in the commit; undefined when it has none. */
export function entryAt(repoRoot: string, commit: string, path: string): Side | undefined {
  const entry = /^(\d+) \w+ ([0-9a-f]+)\t/.exec(git(repoRoot, '--literal-pathspecs', 'ls-tree', '-z', '--full-tree', commit, '--', path).toString('utf-8'));
  return entry ? { mode: entry[1]!, sha: entry[2]! } : undefined;
}

/** Whether the commit has a regular file at this path, and not a folder, a link or a submodule. */
function hasFile(repoRoot: string, commit: string, path: string): boolean {
  return git(repoRoot, '--literal-pathspecs', 'ls-tree', '-z', '--full-tree', commit, '--', path).toString('utf-8').startsWith('100');
}

/** Whether a file of this commit has this line, without surrounding space. */
export function hasLine(repoRoot: string, commit: string, line: string): boolean {
  // An argument cannot have a NUL byte, and bytes that are not UTF-8 were replaced. Search for a part without them.
  const part = line.split(/[\0\uFFFD]/).reduce((longest, next) => (next.length > longest.length ? next : longest))
    .slice(0, SEARCH_TEXT_LENGTH).replace(/[\uD800-\uDBFF]$/, '');
  if (part === '') return false;
  try {
    return git(
      repoRoot, '-c', 'grep.lineNumber=false', '-c', 'grep.column=false', '-c', 'color.grep=false',
      'grep', '-h', '-a', '-F', '-e', part, commit,
    ).toString('utf-8').split('\n').some((found) => found.trim() === line);
  } catch (err) {
    if ((err as { status?: number }).status === 1) return false;
    throw err;
  }
}

/**
 * Whether the change `base..tip` adds, in any file, lines of one of these commits and nothing else next to them. At least
 * one of them must be nowhere in `base`. A line such as `return null;` among new lines of the worker is its own work.
 */
export function addsOnlyLinesOf(repoRoot: string, commits: string[], base: string, tip: string): boolean {
  const hunks = addedLines(repoRoot, base, tip).flat().filter((hunk) => hunk.length > 0);
  return commits.some((commit) => {
    const lines = addedLines(repoRoot, `${commit}^`, commit).flat(2);
    const counts = lines.some(isTelling) ? isTelling : (): boolean => true;
    const known = new Set(lines);
    return hunks.filter((hunk) => hunk.every((line) => known.has(line))).flat()
      .some((line) => counts(line) && !hasLine(repoRoot, base, line));
  });
}

/** The lines of `from` that `to` lacks, by file and line number in `from`. Blank lines are left out unless `blank` is set. */
function lackedLines(repoRoot: string, from: string, to: string, blank = false): Map<string, string> {
  const lacked = new Map<string, string>();
  let file = '';
  let number = 0;
  let left = 0;
  for (const line of git(
    repoRoot, 'diff-tree', '-r', '-p', '--text', '--unified=0', '--inter-hunk-context=0', '--no-renames', '--no-ext-diff', '--no-textconv',
    '--no-color', '--ignore-submodules=none', from, to,
  ).toString('utf-8').split('\n')) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? /.exec(line);
    if (hunk) {
      number = Number(hunk[1]);
      left = Number(hunk[2] ?? '1');
    } else if (left > 0) {
      if (blank || line.slice(1).trim() !== '') lacked.set(`${file}\0${number}`, line.slice(1).trim());
      number += 1;
      left -= 1;
    } else if (line.startsWith('diff ')) file = line;
  }
  return lacked;
}

/** The files of `from`, or of these `paths` in it, that `to` does not have, by the header line that lackedLines() uses. */
function deletedFiles(repoRoot: string, from: string, to: string, paths: string[] = []): Set<string> {
  return new Set(git(
    repoRoot, '--literal-pathspecs', 'diff-tree', '-r', '-p', '--text', '--unified=0', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color',
    '--diff-filter=DT', from, to, '--', ...paths,
  ).toString('utf-8').split('\n').filter((line) => line.startsWith('diff ')));
}

/**
 * The files that this commit deleted, a later one up to `formerTip` restored, and `tip` renamed since. Such a worker has the
 * restored file under a new name, so it did not keep the deletion. A name that the commit itself gave the file does not count.
 */
export function renamedAfterRestore(repoRoot: string, commit: string, formerTip: string, tip: string): Set<string> {
  const changes = changedPaths(repoRoot, `${commit}^`, commit);
  const restored = Array.from(changes).filter(([path, { to }]) => (
    to.mode === NO_FILE && hasPath(repoRoot, formerTip, path) && !hasPath(repoRoot, tip, path)
  )).map(([path]) => path);
  if (restored.length === 0) return new Set();
  const renames = renamesSince(repoRoot, formerTip, tip);
  return new Set(restored.filter((path) => Array.from(renames.get(path) ?? []).some((target) => (
    changes.get(target)?.from.mode !== NO_FILE && hasPath(repoRoot, tip, target)
  ))));
}

/**
 * Whether merging `tip` into the leader would remove a line that this commit removed. The worker's history does not tell
 * whose removal it is: after a squash or a rebase, the one kept from the commit is in a commit of the worker. The place
 * does: the commit and the worker must lack the same line of `base`. Equal text elsewhere, such as `}`, says nothing. A
 * worker that deleted or renamed the whole file did not keep the removal, unless the commit deleted the file as well. And
 * where the commit deleted the file, a worker that has it, also as one of the `renamed` ones, did not keep the deletion.
 */
export function dropsLinesOf(
  repoRoot: string, commit: string, base: string, leaderSha: string, tip: string, renamed: Set<string>,
): boolean {
  const lines = (from: string, to: string): Set<string> => {
    const file = (place: string): string => place.slice(0, place.lastIndexOf('\0'));
    return new Set(Array.from(lackedLines(repoRoot, from, to, true), ([place, line]) => `${file(place)}\0${line}`));
  };
  const removed = lines(`${commit}^`, commit);
  if (removed.size === 0) return false;
  const inLeader = lines(leaderSha, tip);
  const byCommit = lackedLines(repoRoot, base, commit, true);
  const [deleted, gone] = [deletedFiles(repoRoot, base, commit), deletedFiles(repoRoot, base, tip)];
  const moved = renamed.size > 0 ? deletedFiles(repoRoot, base, tip, Array.from(renamed)) : new Set<string>();
  return Array.from(lackedLines(repoRoot, base, tip, true)).some(([place, line]) => {
    const file = place.slice(0, place.lastIndexOf('\0'));
    const key = `${file}\0${line}`;
    return deleted.has(file) === gone.has(file) && !moved.has(file) && byCommit.has(place) && removed.has(key) && inLeader.has(key);
  });
}

/** The lines that `to` added to `from` and `tip` still has where `to` has them, by the header line of the file. */
function keptLines(repoRoot: string, from: string, to: string, tip: string, blank = false): Array<[string, string]> {
  const gone = lackedLines(repoRoot, to, tip, blank);
  return Array.from(lackedLines(repoRoot, to, from, blank)).filter(([place]) => !gone.has(place))
    .map(([place, line]) => [place.slice(0, place.lastIndexOf('\0')), line]);
}

/**
 * Whether `tip` has a line that this commit added, in the place where the commit has it, and `base` does not. An equal line
 * elsewhere, such as an import in a new file, is the worker's own. A file that the worker renamed or copied is compared
 * under its new name too.
 */
export function keepsAddedLinesOf(repoRoot: string, commit: string, base: string, tip: string): boolean {
  const added = Array.from(lackedLines(repoRoot, commit, `${commit}^`));
  const counts = added.some(([, line]) => isTelling(line)) ? isTelling : (): boolean => true;
  const [inBase, inTip] = [lackedLines(repoRoot, commit, base), lackedLines(repoRoot, commit, tip)];
  const missing = added.filter(([place, line]) => counts(line) && inBase.has(place));
  if (missing.some(([place]) => !inTip.has(place))) return true;
  if (missing.length === 0) return false;
  const files = Array.from(changedPaths(repoRoot, `${commit}^`, commit)).filter(([, { to }]) => to.mode.startsWith('100'));
  const renames = renamesSince(repoRoot, commit, tip, files.map(([path]) => path));
  return files.some(([path, { to }]) => Array.from(renames.get(path) ?? []).some((name) => {
    const [mine, theirs] = [entryAt(repoRoot, tip, name), entryAt(repoRoot, base, name)];
    if (!mine?.mode.startsWith('100')) return false;
    const [header] = addedByFile(repoRoot, `${commit}^`, commit, 0, [path]).keys();
    const lacks = (sha: string): ((line: number) => boolean) => {
      const hunks = blobHunksOf(repoRoot, to.sha, sha);
      return (line) => hunks.some(({ start, end }) => start <= line && line < end);
    };
    const tipLacks = lacks(mine.sha);
    const baseLacks = theirs?.mode.startsWith('100') ? lacks(theirs.sha) : (): boolean => true;
    return missing.some(([place]) => {
      const at = place.lastIndexOf('\0');
      const line = Number(place.slice(at + 1));
      return place.slice(0, at) === header && !tipLacks(line) && baseLacks(line);
    });
  }));
}

/**
 * Whether a line that `tip` still has is there by chance: it is among other lines that `tip` adds to the leader's version
 * and the commits do not have, and the leader has the same line elsewhere, such as `return null;` in a new function.
 */
function isCommonLine(repoRoot: string, line: string, dropped: Set<string>, hunks: string[][], leaderSha: string): boolean {
  return hunks.filter((hunk) => hunk.includes(line)).every((hunk) => hunk.some((other) => !dropped.has(other)))
    && hasLine(repoRoot, leaderSha, line);
}

/**
 * The lines, without surrounding space, that `tip` has from this commit of its history: it never wrote them itself. By the
 * header line of the file, because the same line in another file, such as a blank one, can be the worker's own.
 */
function inheritedLines(repoRoot: string, commit: string, tip: string): Map<string, Set<string>> {
  const files = new Map<string, Set<string>>();
  for (const [path, { to }] of changedPaths(repoRoot, `${commit}^`, commit)) {
    if (!to.mode.startsWith('100') || !hasFile(repoRoot, tip, path)) continue;
    const lines = new Set<string>();
    for (const file of addedByFile(repoRoot, `${commit}^`, commit, 0, [path]).keys()) files.set(file, lines);
    let mine = false;
    for (const line of git(
      repoRoot, 'blame', '--line-porcelain', '--no-textconv', '--ignore-revs-file=', `${commit}^..${tip}`, '--', path,
    ).toString('utf-8').split('\n')) {
      if (line.startsWith('\t')) {
        if (mine) lines.add(line.trim());
      } else if (/^[0-9a-f]{40,64} \d+ \d+/.test(line)) mine = line.startsWith(`${commit} `);
    }
  }
  return files;
}

/**
 * Whether merging `tip` into the leader would add a line that this commit added, in the same place. One line is enough:
 * the worker can have kept a part of the commit where a later commit removed all of it. Lines without a letter or digit,
 * such as `}`, count beside others only if the worker has them from the commit and they are not there by chance. Blame
 * says whether a line that the leader also has elsewhere is the worker's or the commit's. The same text in new code of the
 * worker says nothing. movesLinesOf() finds lines in other places, where one line can match by chance.
 */
export function keepsLinesOf(repoRoot: string, commit: string, base: string, leaderSha: string, tip: string): boolean {
  const [added, notInLeader, own] = [[base, tip], [leaderSha, tip], [`${commit}^`, commit]]
    .map(([from, to]) => addedByFile(repoRoot, from!, to!, 0, [], true)) as [LinesByFile, LinesByFile, LinesByFile];
  const word = (line: string): boolean => /[\p{L}\p{N}]/u.test(line);
  let inherited: Map<string, Set<string>> | undefined;
  // Blame alone tells whether the worker has the retained line from the commit, even when the leader also has the same line elsewhere.
  const isFromCommit = (file: string, line: string): boolean => (
    (inherited ??= inheritedLines(repoRoot, commit, tip)).get(file)?.has(line) === true
  );
  // Beside it the worker only edited lines that the leader has, and added none: the line is not part of new code.
  const isBesideEdits = (file: string, line: string, dropped: string[]): boolean => {
    const path = pathOfHeader(repoRoot, leaderSha, tip, file);
    return path !== undefined && hunksOf(repoRoot, leaderSha, tip, path).some(({ start, end, text }) => {
      const lines = text.split('\n').filter((other) => other.startsWith('+')).map((other) => other.slice(1).trim());
      return lines.includes(line) && lines.filter((other) => !dropped.includes(other)).length <= end - start;
    });
  };
  const isInherited = (file: string, line: string, others: string[]): boolean => isFromCommit(file, line)
    && (line === '' || others.every((other) => other === '' || hasLine(repoRoot, leaderSha, other)) || isBesideEdits(file, line, others));
  return keptLines(repoRoot, `${commit}^`, commit, tip, true).some(([file, line]) => {
    const lines = own.get(file)?.flat() ?? [];
    if (line !== '' && !word(line) && lines.some(word) && !isFromCommit(file, line)) return false;
    return [added, notInLeader].every((byFile) => byFile.get(file)?.flat().includes(line))
      && ((line !== '' && !isCommonLine(repoRoot, line, new Set(lines), notInLeader.get(file)!, leaderSha)) || isInherited(file, line, lines));
  });
}

export function hunksOf(repoRoot: string, from: string, to: string, path: string): Place[] {
  return parseHunks(git(
    repoRoot, '--literal-pathspecs', 'diff-tree', '-r', '-p', '--text', '--unified=0', '--inter-hunk-context=0', '--no-renames', '--no-ext-diff',
    '--no-textconv', '--no-color', from, to, '--', path,
  ).toString('utf-8'));
}

/** The same between two entries, comparing gitlinks by the commit ids they name since their objects live elsewhere. */
function entryHunksOf(repoRoot: string, from: Side, to: Side): Place[] {
  if (from.mode !== GITLINK_MODE && to.mode !== GITLINK_MODE) return blobHunksOf(repoRoot, from.sha, to.sha);
  if (from.mode !== GITLINK_MODE || to.mode !== GITLINK_MODE || from.sha === to.sha) return [];
  return [{ start: 1, end: 2, to: 1, added: 1, text: `\n-Subproject commit ${from.sha}\n+Subproject commit ${to.sha}\n` }];
}

/**
 * Whether `tip` changes the leader's file in the place of one of these hunks, and so can have an edited form of it. With `since`, a
 * dropped commit that had the file as `path` and is in the history of `tip`, which has it as `name`, the history decides what is an edited
 * form of a dropped line: similar text can be the worker's own, and an edited line can have nothing in common with the first one.
 */
function editsHunksOf(
  repoRoot: string, leaderSha: string, tip: string, path: string, hunks: Place[], mine = hunksOf(repoRoot, leaderSha, tip, path),
  since?: { commit: string; path: string; name: string },
): boolean {
  const pairs = mine.flatMap((own) => hunks.filter((theirs) => samePlace(own, theirs)).map((theirs) => [own, theirs] as const));
  // The history also finds a line that the worker moved to another place of the file before it edited it.
  if (mine.length === 0 || (pairs.length === 0 && since === undefined)) return false;
  const leader = changedPaths(repoRoot, leaderSha, tip).get(path)?.from;
  const leaderText = leader && /^100/.test(leader.mode) ? git(repoRoot, 'cat-file', 'blob', leader.sha).toString('utf-8') : '';
  const known = wordsOf(leaderText);
  const isTakenBack = since ? takenBackSince(repoRoot, since, tip, leaderText) : (): boolean => false;
  const similar = (own: Place, theirs: Place): string[] => [
    ...(editsSpaces(own, theirs) ? [''] : []), ...wordlessEditsOf(own, theirs), ...editedLinesOf(own, theirs, known),
  ];
  // New work can be where the commits had only added lines, or where the worker took the leader's lines back, so its place alone says nothing.
  return pairs.some(([own, theirs]) => (theirs.start < theirs.end && !isTakenBack(theirs))
    || editsBinary(own, theirs)
    || (since === undefined && (similar(own, theirs).length > 0 || setsTheSame(own, theirs))))
    || (since !== undefined && hasEditedLineOf(repoRoot, since.commit, since.path, tip, since.name, pairs, mine, hunks, similar));
}

/** The user's configuration must not change output that is parsed: log.showSignature adds the signature check of each commit. */
const LOG_CONFIG = ['-c', 'log.diffMerges=separate', '-c', 'log.showSignature=false'];

/** More paths are not compared one by one: Git takes them as arguments, which have a limited size. */
const MAX_COMPARED_PATHS = 500;

/**
 * Where the files of `commit` are in `tip` if its history renamed them. Each step is compared alone: a small file that was
 * renamed and then edited has nothing in common with its first version. A squash leaves only the first and last version.
 * A merge commit can rename a file too, so it is compared with each parent. A path that was made again after its file moved
 * away can be renamed again: then both names count.
 * With `copied`, the copies of these files count as well, also of a file that did not change in the same commit. Only
 * the paths that can matter are compared: Git would compare each new file with the whole repository.
 */
export function renamesSince(repoRoot: string, commit: string, tip: string, copied?: string[]): Map<string, Set<string>> {
  const renames = new Map<string, Set<string>>();
  let detect = ['-M', '--diff-filter=R'];
  let paths: string[] = [];
  if (copied) {
    const created = git(
      repoRoot, ...LOG_CONFIG, 'log', '-m', '--format=', '--no-renames', '--diff-filter=A', '--name-only', '-z', `${commit}..${tip}`, '--',
    ).toString('utf-8').split('\0').filter(Boolean);
    if (created.length === 0) return renames;
    detect = ['-C', '--find-copies-harder', '--diff-filter=RC'];
    paths = Array.from(new Set([...copied, ...created]));
    // Git takes the paths as arguments, which have a limited size. Without them the search is slow but the same.
    if (paths.length > MAX_COMPARED_PATHS) paths = [];
  }
  for (const args of [['log', '-m', '--reverse', '--topo-order', '--format=', `${commit}..${tip}`], ['diff-tree', '-r', commit, tip]]) {
    const fields = git(
      repoRoot, '--literal-pathspecs', ...LOG_CONFIG, args[0]!, ...detect, '-l0', '--ignore-submodules=none', '--name-status', '-z', ...args.slice(1), '--', ...paths,
    ).toString('utf-8').split('\0').filter(Boolean);
    const steps = new Map<string, Set<string>>();
    for (let i = 0; i + 2 < fields.length; i += 3) {
      const [from, to] = [fields[i + 1]!, fields[i + 2]!];
      const isCopy = fields[i]!.startsWith('C');
      const moved = Array.from(steps.values()).filter((names) => (isCopy ? names.has(from) : names.delete(from)));
      for (const names of moved) names.add(to);
      if (moved.length === 0) steps.set(from, (steps.get(from) ?? new Set()).add(to));
    }
    for (const [from, names] of steps) if (!renames.has(from)) renames.set(from, names);
  }
  return renames;
}

/** A symlink whose target differs from a dropped commit's symlink entry is an edited form of it. */
const editsSymlink = (mine: Side, theirs: Side): boolean => (
  mine.mode === SYMLINK_MODE && theirs.mode === SYMLINK_MODE && mine.sha !== theirs.sha
);

const isFile = (entry: Side | undefined): entry is Side => entry !== undefined && entry.mode.startsWith('100');

const isEmpty = (repoRoot: string, { sha }: Side): boolean => git(repoRoot, 'cat-file', '-s', sha).toString('utf-8').trim() === '0';

/** The subject of the commit that joins two histories of a held worker, see carryingTipAt(). */
export const JOINED_HISTORY = 'History of a held worker';

/** Whether no line of a file can show where it came from: it is binary, empty, or has only signs. */
const isOpaque = (repoRoot: string, { sha }: Side): boolean => {
  const content = git(repoRoot, 'cat-file', 'blob', sha);
  return content.includes(0) || !/[\p{L}\p{N}_$]/u.test(content.toString('utf-8'));
};

/** Whether a file can be an edited form of another where no line shows it. Text in place of a binary file is new, but an empty file can get any content. */
const isStillOpaque = (repoRoot: string, theirs: Side, mine: Side): boolean => (
  isEmpty(repoRoot, theirs) || isEmpty(repoRoot, mine) || (isOpaque(repoRoot, theirs) && isOpaque(repoRoot, mine))
);

/** Whether the leader has a file that this commit added. Another file can be at its path since. */
const hasAdded = (repoRoot: string, leaderSha: string, path: string, added: Side): boolean => entryAt(repoRoot, leaderSha, path)?.sha === added.sha;

/**
 * Whether `tip` still has a file that this commit added and the leader does not have, where the lines cannot show it. `names` are the names that the file can have now.
 */
const keepsOpaqueFile = (repoRoot: string, commit: string, path: string, added: Side, names: Iterable<string>, leaderSha: string, tip: string): boolean => (
  Array.from(names).some((name) => {
    const mine = entryAt(repoRoot, tip, name);
    return isFile(mine) && isStillOpaque(repoRoot, added, mine) && !hasPath(repoRoot, leaderSha, name)
      && linesSince(repoRoot, commit, path, new Map(), tip, name) !== undefined;
  })
);

/**
 * Whether the worker's own commits up to `tip` gave this file one of these contents again, after it had the one of `commit`. A merge of the
 * leader brings in commits that did so as well: they are behind the second parent. In a tip that joins two histories of the worker, that is its later one.
 */
function tookBack(repoRoot: string, commit: string, tip: string, name: string, contents: string[]): boolean {
  const gaveBack = (range: string): boolean => git(
    repoRoot, '--literal-pathspecs', 'log', '--first-parent', '--diff-merges=first-parent', '--format=', '--raw', '--no-abbrev', '--no-renames', '--ignore-submodules=none', range, '--', name,
  ).toString('utf-8').split('\n').some((line) => contents.includes(line.split(' ')[3] ?? ''));
  for (let at = tip; ;) {
    const [parents, subject] = git(repoRoot, 'log', '-1', '--no-show-signature', '--format=%P%n%s', at).toString('utf-8').split('\n');
    const [saved, later] = parents!.split(' ');
    if (subject !== JOINED_HISTORY || !saved || !later) return gaveBack(`${commit}..${at}`);
    // The worker got the commit after the earlier history, which cannot have given anything of it back.
    if (git(repoRoot, 'rev-list', '--max-count=1', commit, `^${saved}`).length > 0) return gaveBack(`${commit}..${later}`);
    if (gaveBack(`${saved}..${later}`)) return true;
    at = saved;
  }
}

/**
 * Whether `tip` still has a submodule or symlink that this commit added or changed, also one that the worker pointed somewhere else since. A worker
 * that took it out, or took the version before or the leader's in between, and then set another one has its own one.
 */
const keepsLink = (repoRoot: string, commit: string, { from, to }: { from: Side; to: Side }, path: string, names: Iterable<string>, leaderSha: string, tip: string): boolean => (
  Array.from(names).some((name) => {
    const [mine, leader, before] = [entryAt(repoRoot, tip, name), entryAt(repoRoot, leaderSha, name), entryAt(repoRoot, leaderSha, path)];
    if (mine?.mode !== to.mode || mine.sha === leader?.sha || mine.sha === from.sha) return false;
    if (mine.sha === to.sha) return true;
    return !tookBack(repoRoot, commit, tip, name, ['0'.repeat(to.sha.length), from.sha, leader?.sha, before?.sha].filter((sha) => sha !== undefined));
  })
);

/**
 * Whether `tip` still has a file of this commit where no line can show it: one that the commit added and the leader does not have, or an
 * opaque one that it changed and the worker changed again without taking the version before or the leader's in between. A worker that has one of
 * these versions now has nothing of the commit, also without a commit that gave it back, as after a rebase. A submodule or symlink counts too.
 */
export function keepsOpaqueFileOf(repoRoot: string, commit: string, leaderSha: string, tip: string): boolean {
  const files = Array.from(changedPaths(repoRoot, `${commit}^`, commit)).filter(([, { to }]) => to.mode !== NO_FILE);
  if (files.length === 0) return false;
  const renames = renamesSince(repoRoot, commit, tip, files.map(([path]) => path));
  return files.some(([path, { from, to }]) => {
    const names = [path, ...(renames.get(path) ?? [])];
    if (!isFile(to)) return keepsLink(repoRoot, commit, { from, to }, path, names, leaderSha, tip);
    if (from.mode === NO_FILE) return !hasAdded(repoRoot, leaderSha, path, to) && keepsOpaqueFile(repoRoot, commit, path, to, names, leaderSha, tip);
    if (!isOpaque(repoRoot, to)) return false;
    return names.some((name) => {
      const mine = entryAt(repoRoot, tip, name);
      const others = [from.sha, entryAt(repoRoot, leaderSha, path)?.sha, entryAt(repoRoot, leaderSha, name)?.sha].filter((sha) => sha !== undefined);
      return isFile(mine) && !others.includes(mine.sha) && isStillOpaque(repoRoot, to, mine) && linesSince(repoRoot, commit, path, new Map(), tip, name) !== undefined
        && !tookBack(repoRoot, commit, tip, name, others);
    });
  });
}

/**
 * Whether `tip` differs from the leader in the place that this commit had changed, where a later commit up to `formerTip`
 * undid it. The worker can have kept an edited form of the change, which no comparison of lines finds. What differs
 * between the leader and `formerTip` as well is newer leader work and not a change of the commit. A file that the worker
 * renamed or copied is compared under its new name, also when the worker made the old path again. One that the leader
 * renamed is compared with the leader's file under its new name: with a missing file, every line would look like the worker's.
 */
export function editsPlaceOf(repoRoot: string, commit: string, formerTip: string, leaderSha: string, tip: string): boolean {
  const edited = changedPaths(repoRoot, leaderSha, tip);
  const undoneIn = (path: string): Place[] => {
    const newer = new Set(hunksOf(repoRoot, leaderSha, formerTip, path).map(({ start, text }) => `${start} ${text}`));
    return hunksOf(repoRoot, leaderSha, commit, path).filter(({ start, text }) => !newer.has(`${start} ${text}`));
  };
  let renames: Map<string, Set<string>> | undefined;
  let leaderRenames: Array<Map<string, Set<string>>> | undefined;
  const renamedByLeader = (path: string): Array<{ name: string; entry: Side }> => {
    leaderRenames ??= git(repoRoot, 'merge-base', '--all', commit, leaderSha).toString('utf-8').split('\n').filter(Boolean)
      .map((base) => renamesSince(repoRoot, base, leaderSha));
    return Array.from(new Set(leaderRenames.flatMap((names) => Array.from(names.get(path) ?? []))))
      .map((name) => ({ name, entry: entryAt(repoRoot, leaderSha, name) }))
      .filter((target): target is { name: string; entry: Side } => isFile(target.entry));
  };
  const changes = Array.from(changedPaths(repoRoot, `${commit}^`, commit));
  const touched = changes.filter(([, { to }]) => to.mode !== NO_FILE).map(([path]) => path);
  return changes.some(([path, { from, to }]) => {
    // A file that the worker has is no edited form of its deletion.
    if (to.mode === NO_FILE) return false;
    if (to.mode === GITLINK_MODE) {
      renames ??= renamesSince(repoRoot, commit, tip, touched);
      return keepsLink(repoRoot, commit, { from, to }, path, [path, ...(renames.get(path) ?? [])], leaderSha, tip);
    }
    const moved = isFile(to) && !hasPath(repoRoot, leaderSha, path) ? renamedByLeader(path) : [];
    if (moved.length > 0) {
      renames ??= renamesSince(repoRoot, commit, tip, touched);
      const former = entryAt(repoRoot, formerTip, path);
      const names = [path, ...(renames.get(path) ?? [])];
      return moved.some(({ name, entry }) => {
        const newer = new Set((isFile(former) ? blobHunksOf(repoRoot, entry.sha, former.sha) : []).map(({ start, text }) => `${start} ${text}`));
        const undone = blobHunksOf(repoRoot, entry.sha, to.sha).filter(({ start, text }) => !newer.has(`${start} ${text}`));
        return undone.length > 0 && Array.from(new Set([...names, name])).some((own) => {
          const mine = entryAt(repoRoot, tip, own);
          return isFile(mine) && mine.sha !== entry.sha
            && editsHunksOf(repoRoot, leaderSha, tip, name, undone, blobHunksOf(repoRoot, entry.sha, mine.sha), { commit, path, name: own });
        });
      });
    }
    if (from.mode === NO_FILE && isFile(to) && !hasAdded(repoRoot, leaderSha, path, to)) {
      renames ??= renamesSince(repoRoot, commit, tip, touched);
      const isKept = keepsOpaqueFile(repoRoot, commit, path, to, [path, ...(renames.get(path) ?? [])], leaderSha, tip);
      if (isKept || (isEmpty(repoRoot, to) && !hasPath(repoRoot, leaderSha, path))) return isKept;
    }
    const own = edited.get(path);
    // A worker that put a link or a submodule in place of the file has nothing of its content left, as if it had deleted the file.
    if (own && own.to.mode !== NO_FILE && (own.from.mode === NO_FILE || own.to.mode.slice(0, 3) === own.from.mode.slice(0, 3))) {
      const undone = undoneIn(path);
      if (undone.length > 0 && (editsSymlink(own.to, to) || editsHunksOf(repoRoot, leaderSha, tip, path, undone, undefined, { commit, path, name: path }))) return true;
    }
    // The worker can have the file under another name or as a copy, whatever is at the path now.
    renames ??= renamesSince(repoRoot, commit, tip, touched);
    const targets = Array.from(renames.get(path) ?? []).filter((name) => (edited.get(name)?.to.mode ?? NO_FILE) !== NO_FILE);
    if (targets.length === 0) return false;
    const undone = undoneIn(path);
    if (undone.length === 0) return false;
    const leader = entryAt(repoRoot, leaderSha, path);
    return targets.some((name) => {
      const target = edited.get(name)!.to;
      if (leader && target.mode === leader.mode && target.sha === leader.sha) return false;
      return editsSymlink(target, to) || editsHunksOf(repoRoot, leaderSha, tip, path, undone, leader
        ? entryHunksOf(repoRoot, leader, target) : hunksOf(repoRoot, leaderSha, tip, name), { commit, path, name });
    });
  });
}

/**
 * Whether `tip` adds, in or right next to the place that `formerTip` had changed, an edited form of a line that `formerTip`
 * added there: an edited copy of a dropped line beside the leader's later version of it.
 */
function addsEditedCopy(repoRoot: string, formerTip: string, base: string, tip: string, path: string): boolean {
  const pairs = hunksOf(repoRoot, base, tip, path).flatMap((mine) => hunksOf(repoRoot, base, formerTip, path)
    .filter((theirs) => mine.start <= theirs.end && theirs.start <= mine.end).map((theirs) => [mine, theirs] as const));
  if (pairs.length === 0) return false;
  const { mode, sha } = changedPaths(repoRoot, base, tip).get(path)!.from;
  const known = wordsOf(/^100/.test(mode) ? git(repoRoot, 'cat-file', 'blob', sha).toString('utf-8') : '');
  return pairs.some(([mine, theirs]) => editedLinesOf(mine, theirs, known).length > 0 || setsTheSame(mine, theirs));
}

/**
 * Whether a worker that merged `base`, the leader's later version, has it in place of the dropped commits that end in
 * `formerTip`. Files that only the leader changed since are not compared, and an edit of the worker next to the leader's
 * lines conflicts here without meaning anything. In both cases the lines must show that nothing of the commits is left.
 */
export function tookVersionOf(repoRoot: string, commits: string[], formerTip: string, base: string, tip: string): boolean {
  const touched = new Set(commits.flatMap((commit) => Array.from(changedPaths(repoRoot, `${commit}^`, commit).keys())));
  const ignored = new Set(Array.from(changedPaths(repoRoot, formerTip, base).keys()).filter((path) => !touched.has(path)));
  const { altered, conflicts } = remergeTree(repoRoot, formerTip, base, tip, ignored)
    ?? remergePaths(repoRoot, formerTip, base, tip, ignored);
  if (altered) return false;
  if (ignored.size === 0 && conflicts.length === 0) return true;
  const added = addedByFile(repoRoot, base, tip);
  if ([...commits.map((commit) => [`${commit}^`, commit]), [base, formerTip]].some(([from, to]) => {
    const lines = addedLines(repoRoot, from!, to!).flat(2);
    const counts = lines.some(isTelling) ? isTelling : (): boolean => true;
    return keptLines(repoRoot, from!, to!, tip).some(([file, line]) => (
      counts(line) && added.get(file)?.flat().includes(line) && !isCommonLine(repoRoot, line, new Set(lines), added.get(file)!, base)
    ));
  })) return false;
  if (conflicts.length === 0) return true;
  if (conflicts.length > MAX_COMPARED_PATHS || driverSettles(repoRoot, conflicts, tip)) return false;
  const changes = changedPaths(repoRoot, base, tip);
  if (conflicts.some((path) => changes.get(path)?.from.mode !== changes.get(path)?.to.mode)) return false;
  if (conflicts.some((path) => editsHunksOf(repoRoot, base, tip, path, hunksOf(repoRoot, base, formerTip, path))
    || addsEditedCopy(repoRoot, formerTip, base, tip, path))) return false;
  const lines = (from: string, to: string): string[] => Array.from(addedByFile(repoRoot, from, to, 0, conflicts).values()).flat(2);
  const lacks = new Set(lines(tip, base));
  return !lines(formerTip, base).some((line) => lacks.has(line));
}

/**
 * Whether the change `base..tip` adds, in any file, a block of neighbouring lines that this commit added. Unlike
 * addsLinesOf(), it does not take one common line for moved work. Each hunk of the commit is judged alone: three
 * neighbouring lines of it must match, or all of its lines if it has fewer. Such a short hunk does not count when all of
 * its lines were in the repository before the commit. Lines that the change adds far apart are not neighbours.
 */
export function movesLinesOf(repoRoot: string, commit: string, base: string, tip: string): boolean {
  const added = addedLines(repoRoot, base, tip, MOVED_BLOCK_GAP).flat();
  return addedLines(repoRoot, `${commit}^`, commit).flat().some((hunk) => {
    const counts = hunk.some(isTelling) ? isTelling : (): boolean => true;
    const lines = hunk.filter(counts);
    const length = Math.min(MOVED_RUN_LENGTH, lines.length);
    if (length === 0) return false;
    const runs = (from: string[]): string[] => (
      from.slice(length - 1).map((_, index) => from.slice(index, index + length).join('\n'))
    );
    const known = new Set(runs(lines));
    if (!added.some((block) => runs(block.filter(counts)).some((run) => known.has(run)))) return false;
    return (length === MOVED_RUN_LENGTH && counts === isTelling)
      || lines.some((line) => !hasLine(repoRoot, `${commit}^`, line));
  });
}

/** The path of the file with this header line of Git in the change `from..to`. */
export function pathOfHeader(repoRoot: string, from: string, to: string, header: string): string | undefined {
  const paths = Array.from(changedPaths(repoRoot, from, to).keys());
  // Git quotes a path with special characters in the header.
  return paths.find((path) => header === `diff --git a/${path} b/${path}`)
    ?? paths.find((path) => addedByFile(repoRoot, from, to, 0, [path]).has(header));
}
