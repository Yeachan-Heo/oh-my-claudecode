// Whether a leader has undone a change, judged from what a merge would do: a copy of the change in its history may have been reverted.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const MAX_BUFFER = 256 * 1024 * 1024;

interface Side { mode: string; sha: string }

/** What merging a change again does: nothing, alter something without a conflict, or only conflict. */
export type RemergeResult = 'same' | 'altered' | 'conflict';

/** A merge without the merge drivers of the checkout: whether it alters anything, and the paths it leaves in conflict. */
interface PlainMerge { altered: boolean; conflicts: string[] }

/** The answers for one leader head. Another head starts empty, so no answer outlives the head it was made for. */
let answers = { repoRoot: '', onto: '', byChange: new Map<string, RemergeResult>() };

/** Messages that Git prints when an object it needs is missing, as in a partial clone. */
const MISSING_OBJECT = /unable to read|bad file|bad object|could not fetch|Not a valid object name/;

function git(cwd: string, ...args: string[]): Buffer {
  return execFileSync('git', args, { cwd, stdio: 'pipe', windowsHide: true, maxBuffer: MAX_BUFFER });
}

/** Paths that differ between two commits, each with its old and new side. Renames are a removal and an addition. */
function changedPaths(repoRoot: string, from: string, to: string): Map<string, { from: Side; to: Side }> {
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

/**
 * Merges the change into one text file of the leader. Binary content conflicts. A conflicted file still counts as altered
 * when a clean part of the change comes back beside the conflict.
 */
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
      if (typeof (err as { status?: unknown }).status !== 'number') throw err;
      // The merge that keeps our side of each conflict still has the clean parts of the change. Content that cannot be
      // merged at all fails there too, and then nothing comes back.
      try {
        return git(dir, 'merge-file', '-p', '--ours', 'ours', 'base', 'theirs').equals(ours) ? 'conflict' : 'altered';
      } catch {
        return 'conflict';
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Merges files that have the same path on the leader. Used only when Git cannot merge trees, which is Git older than 2.38.
 * Such a Git does not follow a file that either side renamed, so a change to it is not found under the new name.
 */
function remergePaths(repoRoot: string, base: string, commit: string, leaderSha: string): PlainMerge {
  const conflicts: string[] = [];
  const missing = changedPaths(repoRoot, leaderSha, commit);
  for (const [path, change] of changedPaths(repoRoot, base, commit)) {
    const leader = missing.get(path)?.from;
    if (!leader) continue;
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
 * Git's own merge of the change into the leader, so files that either side renamed are followed. It runs in an empty
 * repository that only borrows the objects: attributes, merge drivers and settings of the checkout do not count, and
 * nothing is written to the team's repository. Undefined when Git is older than 2.38.
 */
function remergeTree(repoRoot: string, base: string, commit: string, leaderSha: string): PlainMerge | undefined {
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
    // Only SHA-256 needs the option. Git older than 2.29 does not know it, so SHA-1 must not pass it.
    run('init', '-q', '--bare', '--template=', ...(leaderSha.length === 64 ? ['--object-format=sha256'] : []), '.');
    mkdirSync(join(dir, 'objects', 'info'), { recursive: true });
    writeFileSync(join(dir, 'objects', 'info', 'alternates'), `${objects}\n`);
    // Commits made here give the merge exactly this base; the option for that needs Git 2.40.
    const snapshot = (tree: string, ...parents: string[]): string => (
      run('commit-tree', `${tree}^{tree}`, ...parents.flatMap((parent) => ['-p', parent]), '-m', 'omc').trim()
    );
    const from = snapshot(run('rev-parse', '--verify', `${base}^{commit}`).trim());
    const ours = snapshot(leaderSha, from);
    const theirs = snapshot(commit, from);
    const mergeTrees = (...options: string[]): { tree: string; conflicts: string[] } | undefined => {
      let merged: string;
      try {
        merged = run(
          '-c', 'core.attributesFile=', '-c', 'merge.renames=true', '-c', 'merge.directoryRenames=true',
          'merge-tree', '--write-tree', ...options, '-z', '--name-only', '--no-messages', ours, theirs,
        );
      } catch (err) {
        const failure = err as { status?: unknown; stdout?: Buffer };
        // 1 means conflicts; an older Git does not know the options and prints its usage.
        if (failure.status === 129) return undefined;
        if (failure.status !== 1 || !failure.stdout) throw err;
        merged = failure.stdout.toString('utf-8');
      }
      const [tree, ...conflicts] = merged.split('\0').filter(Boolean);
      return { tree: tree!, conflicts };
    };
    const first = mergeTrees();
    if (!first) return undefined;
    const diffNames = (left: string, right: string): string[] => run(
      'diff-tree', '-r', '-z', '--name-only', '--no-renames', '--ignore-submodules=none', left, right,
    ).split('\0').filter((path) => path !== '');
    const conflicted = new Set(first.conflicts);
    if (conflicted.size === 0) return { altered: diffNames(ours, first.tree).length > 0, conflicts: [] };
    // With our side favored in each conflict, the clean parts of the change show up in the conflicted files too. Such a
    // file counts only where that merge changes it: a content conflict, beside which a part of the change came back.
    // Git older than 2.43 has no -X option, so there any file that the change changes outside the conflicts counts.
    const favored = mergeTrees('-X', 'ours');
    if (!favored) {
      return {
        altered: diffNames(ours, first.tree).some((path) => !conflicted.has(path)),
        conflicts: [...conflicted],
      };
    }
    const settled = new Set(diffNames(first.tree, favored.tree));
    const altered = diffNames(ours, favored.tree).some((path) => !conflicted.has(path) || settled.has(path));
    return { altered, conflicts: [...conflicted] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Whether a merge driver can settle a conflict in one of these paths without anyone noticing. `union` keeps the lines of
 * both sides, and nobody knows what a custom driver does, so both count. `ours` keeps the leader's side, so the change
 * does not come back and does not count. The attributes are those the real merge starts with: the ones in the leader's
 * tree, read through a temporary index, and those of the repository and the user.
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
      if (driver !== 'ours' && !['set', 'unset', 'text', 'binary'].includes(driver)) return true;
    }
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Merges the change `base..commit` into `ontoSha` again. `altered` means that something would come back without a
 * conflict; a file edited at the same lines conflicts in the real merge too, so it cannot come back unnoticed unless a
 * merge driver settles it. A conflicted file still counts as altered when a clean part of the change comes back in it.
 * The answer for the same change is kept while the leader head stays the same, so asking again calls Git no more.
 */
export function remerge(repoRoot: string, base: string, commit: string, ontoSha: string): RemergeResult {
  if (answers.repoRoot !== repoRoot || answers.onto !== ontoSha) answers = { repoRoot, onto: ontoSha, byChange: new Map() };
  const memo = answers;
  const key = `${base}\0${commit}`;
  const known = memo.byChange.get(key);
  if (known) return known;
  const answer = remergeChange(repoRoot, base, commit, ontoSha);
  memo.byChange.set(key, answer);
  return answer;
}

/** The answer of remerge() without its memory. */
function remergeChange(repoRoot: string, base: string, commit: string, ontoSha: string): RemergeResult {
  try {
    const { altered, conflicts } = remergeTree(repoRoot, base, commit, ontoSha) ?? remergePaths(repoRoot, base, commit, ontoSha);
    if (altered) return 'altered';
    if (conflicts.length === 0) return 'same';
    return driverSettles(repoRoot, conflicts, ontoSha) ? 'altered' : 'conflict';
  } catch (err) {
    if (!MISSING_OBJECT.test(String((err as { stderr?: unknown }).stderr ?? ''))) throw err;
    throw new Error(`Cannot merge ${commit} into ${ontoSha}: a partial clone lacks some of its objects. Fetch the missing objects (for example with \`git fetch --no-filter\`) and try again.`);
  }
}

/**
 * The lines a diff adds, without surrounding space, as a list of files with their hunks. Files that Git would show without
 * content, such as binary files or files with the `-diff` attribute, are read as text. A renamed file adds all its lines.
 * Hunks with at most `gap` unchanged lines between them count as one.
 */
function addedLines(repoRoot: string, from: string, to: string, gap = 0): string[][][] {
  const files: string[][][] = [];
  let inHunk = false;
  for (const line of git(
    repoRoot, 'diff-tree', '-r', '-p', '--text', '--unified=0', `--inter-hunk-context=${gap}`, '--no-renames', '--no-ext-diff', '--no-textconv',
    '--no-color', '--ignore-submodules=none', from, to,
  ).toString('utf-8').split('\n')) {
    if (line.startsWith('@@')) {
      inHunk = true;
      files.at(-1)!.push([]);
    } else if (line.startsWith('diff ')) {
      inHunk = false;
      files.push([]);
    } else if (inHunk && line.startsWith('+') && line.trim() !== '+') files.at(-1)!.at(-1)!.push(line.slice(1).trim());
  }
  return files;
}

/** Shorter lines, such as `}` or `return;`, are in many files, so they count only where a change has no longer ones. */
const TELLING_LINE_LENGTH = 8;
const isTelling = (line: string): boolean => line.length >= TELLING_LINE_LENGTH;

/** So many neighbouring lines show that work was moved. One line, such as `return null;`, can match by chance. */
const MOVED_RUN_LENGTH = 3;

/** Git splits a moved block where the new place already has one of its lines, such as an empty one or `}`. */
const MOVED_BLOCK_GAP = 3;

/**
 * Git compiles each search text as a pattern, and a very long one is too large for that. A prefix of a text finds every line
 * that has the text, and the lines found are then compared whole.
 */
const SEARCH_TEXT_LENGTH = 1000;

/** Whether the change `base..tip` adds, in any file, a line that one of these commits added. */
export function addsLinesOf(repoRoot: string, commits: string[], base: string, tip: string): boolean {
  const added = new Set(addedLines(repoRoot, base, tip).flat(2));
  return commits.some((commit) => {
    const lines = addedLines(repoRoot, `${commit}^`, commit).flat(2);
    return (lines.some(isTelling) ? lines.filter(isTelling) : lines).some((line) => added.has(line));
  });
}

/**
 * The longest part of a line without NUL bytes or bytes that were not UTF-8, the only part a search can take. The search
 * takes at most SEARCH_TEXT_LENGTH characters of it; each line it finds is then compared whole.
 */
function searchPart(line: string): string {
  const part = line.split(/[\0\uFFFD]/).reduce((longest, next) => (next.length > longest.length ? next : longest));
  return part.slice(0, SEARCH_TEXT_LENGTH).replace(/[\uD800-\uDBFF]$/, '');
}

/**
 * Which of these lines a commit has, without surrounding space. One git grep lists the files with any part of them, and
 * only those files are read, so no matching line is held in memory.
 */
function linesIn(repoRoot: string, commit: string, lines: string[]): Set<string> {
  const found = new Set<string>();
  // A line with no searchable part cannot be found, as before.
  const wanted = new Set(lines.filter((line) => searchPart(line) !== ''));
  if (wanted.size === 0) return found;
  const dir = mkdtempSync(join(tmpdir(), 'omc-undone-'));
  try {
    writeFileSync(join(dir, 'patterns'), [...new Set([...wanted].map(searchPart))].join('\n'));
    let listed: string;
    try {
      listed = git(
        repoRoot, '-c', 'grep.lineNumber=false', '-c', 'grep.column=false', '-c', 'color.grep=false',
        'grep', '-z', '-l', '-a', '-F', '-f', join(dir, 'patterns'), commit,
      ).toString('utf-8');
    } catch (err) {
      if ((err as { status?: number }).status === 1) return found;
      throw err;
    }
    for (const entry of listed.split('\0')) {
      if (entry === '') continue;
      // Git names each file as the commit, a colon and the path.
      const path = entry.slice(entry.indexOf(':') + 1);
      for (const fileLine of git(repoRoot, 'cat-file', 'blob', `${commit}:${path}`).toString('utf-8').split('\n')) {
        const trimmed = fileLine.trim();
        if (wanted.has(trimmed)) found.add(trimmed);
      }
    }
    return found;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Whether the change `base..tip` adds, in any file, a block of neighbouring lines that this commit added. Unlike
 * addsLinesOf(), it does not take one common line for moved work. Each hunk of the commit is judged alone: three
 * neighbouring lines of it must match, or all of its lines if it has fewer. Such a short hunk does not count when all of
 * its lines were in the repository before the commit. Lines that the change adds far apart are not neighbours.
 */
export function movesLinesOf(repoRoot: string, commit: string, base: string, tip: string): boolean {
  const added = addedLines(repoRoot, base, tip, MOVED_BLOCK_GAP).flat();
  const moved = addedLines(repoRoot, `${commit}^`, commit).flat().flatMap((hunk) => {
    const counts = hunk.some(isTelling) ? isTelling : (): boolean => true;
    const lines = hunk.filter(counts);
    const length = Math.min(MOVED_RUN_LENGTH, lines.length);
    if (length === 0) return [];
    const runs = (from: string[]): string[] => (
      from.slice(length - 1).map((_, index) => from.slice(index, index + length).join('\n'))
    );
    const known = new Set(runs(lines));
    if (!added.some((block) => runs(block.filter(counts)).some((run) => known.has(run)))) return [];
    return [{ lines, strong: length === MOVED_RUN_LENGTH && counts === isTelling }];
  });
  if (moved.some(({ strong }) => strong)) return true;
  // The short hunks are checked together, in one git grep.
  const present = linesIn(repoRoot, `${commit}^`, moved.flatMap(({ lines }) => lines));
  return moved.some(({ lines }) => lines.some((line) => !present.has(line)));
}
