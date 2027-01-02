/**
 * The files that a held worker had when its tip was saved, while it writes its branch anew. A file, or some lines of it, can come back in a later
 * commit than the rest. Until then they are taken as saved, so that what the worker did in between is not read as the removal of them.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Lines `start` up to `start + count` of a file, counted from 0, and the lines there instead, each with its line end. */
interface Hunk { start: number; count: number; added: string[] }

/** An entry of a tree, as Git lists it in a raw difference. `path` has quotes around it where it is unusual. */
export interface SavedEntry { oldMode: string; oldSha: string; mode: string; sha: string; path: string }

/** A file whose lines came back in different commits: the first of these commits, and the text that the file has in each, or undefined for its own. */
export interface PartlySaved { first: number; textAt: (step: number) => string | undefined }

const REGULAR = /^(?:100644|100755|000000)$/;
const HAS_WORD = /[\p{L}\p{N}]/u;

/** The header of a file in a difference. */
export const headerOf = (path: string): string => (path.startsWith('"') ? `diff --git "a/${path.slice(1)} "b/${path.slice(1)}` : `diff --git a/${path} b/${path}`);

/** The changes between two trees, by file header. A file that became another kind of entry has none. Each byte of a file is one character. */
function hunksBetween(cwd: string, from: string, to: string): Map<string, Hunk[] | undefined> {
  const output = execFileSync('git', [
    'diff-tree', '-r', '-p', '--text', '--unified=0', '--inter-hunk-context=0', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=none', from, to,
  ], { cwd, encoding: 'latin1', stdio: 'pipe', windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  const files = new Map<string, Hunk[] | undefined>();
  let hunks: Hunk[] = [];
  let removed = 0;
  let added = 0;
  let isAdded = false;
  for (const line of output.split('\n')) {
    // The counts of a hunk say where it ends: a line of a file can look like a header.
    if (removed > 0 && line.startsWith('-')) { removed -= 1; isAdded = false; }
    else if (added > 0 && line.startsWith('+')) { added -= 1; isAdded = true; hunks.at(-1)!.added.push(`${line.slice(1)}\n`); }
    else if (line.startsWith('\\')) {
      const last = hunks.at(-1)?.added;
      if (isAdded && last?.length) last.push(last.pop()!.slice(0, -1));
    } else if (line.startsWith('diff --git ')) {
      hunks = [];
      files.set(line, files.has(line) ? undefined : hunks);
    } else {
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (!hunk) continue;
      [removed, added] = [Number(hunk[2] ?? 1), Number(hunk[3] ?? 1)];
      // Git names the line before an insertion.
      hunks.push({ start: removed === 0 ? Number(hunk[1]) : Number(hunk[1]) - 1, count: removed, added: [] });
    }
  }
  return files;
}

/** The first and the last commit that has a line as saved, or -1. One that is gone in between and comes back was not taken out. */
interface Agreeing { first: number; last: number }
const agreeing = (steps: boolean[]): Agreeing => ({ first: steps.indexOf(true), last: steps.lastIndexOf(true) });

const linesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/**
 * The files whose saved lines came back, or went away again, in different commits. A file is left out when one of these lines with a word never did:
 * the worker may have edited it, and then only the whole file tells where the history goes on.
 */
export function partlySavedFiles(cwd: string, from: string, savedTree: string, trees: string[], entries: SavedEntry[]): Map<string, PartlySaved> {
  const found = new Map<string, PartlySaved>();
  const regular = entries.filter(({ oldMode, mode }) => REGULAR.test(oldMode) && REGULAR.test(mode));
  if (regular.length === 0) return found;
  const saved = hunksBetween(cwd, savedTree, from);
  const steps = trees.map((tree) => hunksBetween(cwd, savedTree, tree));
  for (const { path, mode, sha } of regular) {
    const header = Buffer.from(headerOf(path), 'utf-8').toString('latin1');
    const changes = steps.map((files) => (files.has(header) ? files.get(header) : []));
    const undone = saved.get(header);
    if (undone === undefined || changes.includes(undefined)) continue;
    const text = mode === '000000' ? '' : execFileSync('git', ['cat-file', 'blob', sha], { cwd, encoding: 'latin1', stdio: 'pipe', windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
    if (text.includes('\0')) continue;
    const lines = linesOf(text);
    const lacking = changes.map((hunks) => new Set(hunks!.flatMap(({ start, count }) => Array.from({ length: count }, (_, i) => start + i))));
    const extra = changes.map((hunks) => new Set(hunks!.flatMap(({ added }) => added)));
    // The saved lines that were not there before, and the lines that the saved file no longer has, each with the commits that agree.
    const back = new Map(undone.flatMap(({ start, count }) => Array.from({ length: count }, (_, i): [number, Agreeing] => [start + i, agreeing(lacking.map((own) => !own.has(start + i)))])));
    const gone = new Map(undone.flatMap(({ added }) => added).map((line): [string, Agreeing] => [line, agreeing(extra.map((own) => !own.has(line)))]));
    const firsts = [...Array.from(back, ([at, steps]) => [lines[at]!, steps] as const), ...gone].filter(([line]) => HAS_WORD.test(line)).map(([, { first }]) => first);
    if (firsts.length === 0 || firsts.includes(-1)) continue;
    found.set(path, {
      first: firsts.reduce((least, first) => Math.min(least, first)),
      textAt: (step) => {
        const isLate = (own: Agreeing | undefined): boolean => own !== undefined && own.last > step;
        if (!Array.from(back.values()).some(isLate) && !Array.from(gone.values()).some(isLate)) return undefined;
        const parts: string[] = [];
        // One by one: a call cannot have as many arguments as a file can have lines.
        const add = (more: string[]): void => { for (const line of more) parts.push(line); };
        let next = 0;
        for (const { start, count, added } of changes[step]!) {
          add(lines.slice(next, start));
          add(added.filter((line) => !isLate(gone.get(line))));
          add(lines.slice(start, start + count).filter((_, i) => isLate(back.get(start + i))));
          next = start + count;
        }
        add(lines.slice(next));
        return parts.map((line, i) => (i < parts.length - 1 && !line.endsWith('\n') ? `${line}\n` : line)).join('');
      },
    });
  }
  return found;
}

/** The line for `git update-index --index-info` that gives a saved file this text, where each character is a byte. */
export function entryWithText(cwd: string, { oldMode, mode, sha, path }: SavedEntry, text: string): string {
  if (mode === '000000' && text === '') return `${mode} ${sha}\t${path}\n`;
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd, input: Buffer.from(text, 'latin1'), encoding: 'utf-8', stdio: 'pipe', windowsHide: true }).trim();
  return `${mode === '000000' ? oldMode : mode} ${blob}\t${path}\n`;
}

/** The tree with these entries in place of its own. Each is a line for `git update-index --index-info`. */
export function treeWith(cwd: string, tree: string, entries: string[]): string {
  if (entries.length === 0) return tree;
  const folder = mkdtempSync(join(tmpdir(), 'omc-saved-files-'));
  try {
    const options = { cwd, env: { ...process.env, GIT_INDEX_FILE: join(folder, 'index') }, encoding: 'utf-8' as const, stdio: 'pipe' as const, windowsHide: true };
    execFileSync('git', ['read-tree', tree], options);
    execFileSync('git', ['update-index', '--add', '--replace', '--index-info'], { ...options, input: entries.join('') });
    return execFileSync('git', ['write-tree'], options).trim();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
