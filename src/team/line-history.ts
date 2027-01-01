// Follows lines of a commit through later history by their place, also where an entry of a list was edited into another one.
import { execFileSync } from 'node:child_process';

const MAX_BUFFER = 256 * 1024 * 1024;

function run(cwd: string, args: string[], input?: string): string {
  return execFileSync('git', args, { cwd, input, stdio: 'pipe', windowsHide: true, maxBuffer: MAX_BUFFER }).toString('utf-8');
}

const git = (cwd: string, ...args: string[]): Buffer => Buffer.from(run(cwd, args));

/** Where a hunk changes the old file: the lines from `start` up to `end`, which are equal for an insertion. The new lines begin at `to`. */
export interface Place { start: number; end: number; to: number; added: number; text: string }

export function parseHunks(diff: string): Place[] {
  return diff.split(/^(?=@@ -)/m).slice(1).map((hunk) => {
    const [header, line, removed = '1', to, added = '1'] = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(hunk)!;
    // Git names the line before an insertion.
    const start = Number(line) + (removed === '0' ? 1 : 0);
    return { start, end: start + Number(removed), to: Number(to), added: Number(added), text: hunk.slice(header.length) };
  });
}

/** The hunks between two file contents, also for a file that has another path on each side. */
export function blobHunksOf(repoRoot: string, from: string, to: string): Place[] {
  return parseHunks(git(
    repoRoot, 'diff', '--text', '--unified=0', '--inter-hunk-context=0', '--no-ext-diff', '--no-textconv', '--no-color', from, to,
  ).toString('utf-8'));
}

/** The name and sign of a line that only sets a value, such as `mode:` of `mode: fast`: the value can be any text without quotes. */
export const settingOf = (line: string): string | undefined => (
  /^(?:-\s+)?((["'`]?)[\p{L}\p{N}_$.-]+\2\s*(?::(?=\s)|=(?![=>])))\s*\S/u.exec(line)?.[1]!.replace(/\s+/g, '')
);

const linesWith = (hunk: Place, sign: '+' | '-'): string[] => (
  hunk.text.split('\n').filter((line) => line.startsWith(sign)).map((line) => line.slice(1).trim())
);

/** Whether `mine` sets a name that `theirs` sets too, to another value, such as `mode: slow` and `mode: fast`. */
export function setsTheSame(mine: Place, theirs: Place): boolean {
  const own = linesWith(mine, '+');
  const names = new Set(own.map(settingOf));
  return linesWith(theirs, '+').some((line) => {
    const name = settingOf(line);
    return name !== undefined && names.has(name) && !own.includes(line);
  });
}

/** The last entry of a list gets a comma when another one follows it, and is still the same entry. */
const withoutComma = (line: string): string => line.replace(/\s*,$/, '');

/** What can follow a value alone in its line: a comma, and a comment on either side of it. */
const AFTER_VALUE = /^\s*(?:\/\*.*?\*\/\s*)?,?\s*(?:\/\/.*|#.*|\/\*.*)?$/;
const VALUES = [
  /^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|[-+]?\.?\d[\w.+-]*)/,
  /^[\p{L}\p{N}_$.-]*[\p{L}\p{N}][\p{L}\p{N}_$.-]*/u,
  /^(?:\[.*\]|\{.*\})/,
];

/** A YAML or Markdown list entry, or a value alone in its line as in a JSON array: a text, a number, a bare word, an array or an object. */
const isEntry = (line: string): boolean => (
  /^(?:[-*+]|\d+[.)])\s+\S/.test(line)
  || VALUES.some((value) => {
    const found = value.exec(line)?.[0];
    return found !== undefined && AFTER_VALUE.test(line.slice(found.length));
  })
);

/** Line numbers, each with the texts that the line can have had in the first commit. */
type Lines = ReadonlyMap<number, ReadonlySet<string>>;

function addLines(lines: Map<number, Set<string>>, line: number, text: string): void {
  const texts = lines.get(line);
  if (texts) texts.add(text);
  else lines.set(line, new Set([text]));
}

function mergeLines(into: Map<number, Set<string>>, from: Lines): void {
  for (const [line, texts] of from) for (const text of texts) addLines(into, line, text);
}

/**
 * Where these lines are after the hunks. An entry stays where a new one has the same text. Otherwise nothing shows which new entry is
 * the edited one and which was added next to it, so each of them counts, also when as many entries replaced its hunk: the history
 * then keeps every text that could be its own. A setting such as `mode: fast` stays where a new line of its hunk has the name, also in
 * a comment.
 */
function moveLines(lines: Lines, hunks: Place[]): Lines {
  const moved = new Map<number, Set<string>>();
  for (const [line, texts] of lines) {
    for (const text of texts) {
      const name = isEntry(text) ? undefined : settingOf(text)?.slice(0, -1).replace(/["'`]/g, '');
      let shift = 0;
      let places = [line];
      for (const hunk of hunks) {
        if (hunk.end <= line) shift += hunk.added - (hunk.end - hunk.start);
        else if (hunk.start <= line) {
          const [from, to] = [linesWith(hunk, '-'), linesWith(hunk, '+')];
          const at = line - hunk.start;
          const isSame = (a: string, b: string): boolean => withoutComma(a) === withoutComma(b);
          const isEdit = (next: string): boolean => (
            isEntry(next) && settingOf(next) === settingOf(from[at]!) && !from.some((old) => isSame(old, next))
          );
          const same = to.findIndex((next) => isSame(next, from[at]!));
          if (same >= 0) places = [hunk.to + same];
          else if (name) places = to.flatMap((next, i) => (next.includes(name) ? [hunk.to + i] : []));
          else places = to.flatMap((next, i) => (isEdit(next) ? [hunk.to + i] : []));
          shift = 0;
          break;
        } else break;
      }
      for (const place of places) addLines(moved, place + shift, text);
    }
  }
  return moved;
}

/** The blob of each of these paths in each commit; none for a missing path, a folder or a submodule. */
function blobsOf(repoRoot: string, commits: string[], paths: string[]): Map<string, string> {
  const blobs = new Map<string, string>();
  const names = commits.flatMap((commit) => paths.map((path) => `${commit}:${path}`));
  // The input has one name in each line. A path with a line break is read alone.
  const plain = names.filter((name) => !name.includes('\n'));
  const found = plain.length === 0 ? [] : run(repoRoot, ['cat-file', '--batch-check=%(objecttype) %(objectname)'], `${plain.join('\n')}\n`).split('\n');
  plain.forEach((name, i) => {
    const blob = /^blob ([0-9a-f]+)$/.exec(found[i] ?? '')?.[1];
    if (blob) blobs.set(name, blob);
  });
  for (const name of names.filter((other) => other.includes('\n'))) {
    const at = name.indexOf(':');
    const blob = /^\d+ blob ([0-9a-f]+)\t/.exec(run(repoRoot, [
      '--literal-pathspecs', 'ls-tree', '-z', '--full-tree', name.slice(0, at), '--', name.slice(at + 1),
    ]))?.[1];
    if (blob) blobs.set(name, blob);
  }
  return blobs;
}

/** The files that each of these commits added, against any of its parents. */
function addedFilesOf(repoRoot: string, commits: string[]): Map<string, string[]> {
  const added = new Map<string, string[]>();
  if (commits.length === 0) return added;
  const output = run(repoRoot, [
    'diff-tree', '--stdin', '-r', '-m', '--no-renames', '--diff-filter=A', '--name-only', '--format=%x01%H', '-z',
  ], `${commits.join('\n')}\n`);
  // A merge has an entry for each parent.
  for (const entry of output.split('\x01').slice(1)) {
    const sha = /^[0-9a-f]+/.exec(entry)![0];
    const names = entry.slice(sha.length).split('\0').map((name) => name.replace(/^\n/, '')).filter(Boolean);
    added.set(sha, [...(added.get(sha) ?? []), ...names]);
  }
  return added;
}

/** The new names of the file `path` of `parent` in `sha`: where it was renamed, and each copy of it. */
function newNamesOf(repoRoot: string, parent: string, sha: string, path: string, added: string[]): string[] {
  const names: string[] = [];
  // In parts, because the names are arguments of the command.
  for (let at = 0; at < added.length; at += 500) {
    const fields = run(repoRoot, [
      '--literal-pathspecs', 'diff-tree', '-r', '-C', '--find-copies-harder', '-l0', '--diff-filter=CR', '--name-status', '-z', parent, sha,
      '--', path, ...added.slice(at, at + 500),
    ]).split('\0');
    for (let i = 0; i + 2 < fields.length; i += 3) if (fields[i + 1] === path) names.push(fields[i + 2]!);
  }
  return names;
}

/**
 * Where these lines of the file `path` in `commit` are in the file `name` of `tip`. Each step of the history is compared with each
 * parent, so a line that a merge kept from one side counts. Undefined when the history does not have the file all the way: one that
 * was deleted and made again is another file.
 */
export function linesSince(repoRoot: string, commit: string, path: string, lines: Lines, tip: string, name: string): Lines | undefined {
  const steps = run(repoRoot, ['rev-list', '--topo-order', '--reverse', '--parents', `${commit}..${tip}`]).split('\n').filter(Boolean)
    .map((line) => line.split(' ') as [string, ...string[]]);
  const blobs = blobsOf(repoRoot, [commit, ...steps.map(([sha]) => sha)], Array.from(new Set([path, name])));
  const blobAt = (sha: string, file: string): string | undefined => {
    const key = `${sha}:${file}`;
    if (!blobs.has(key) && file !== path && file !== name) {
      for (const [found, blob] of blobsOf(repoRoot, [sha], [file])) blobs.set(found, blob);
    }
    return blobs.get(key);
  };
  const added = addedFilesOf(repoRoot, steps.map(([sha]) => sha));
  const states = new Map<string, Map<string, Lines>>([[commit, new Map([[path, lines]])]]);
  for (const [sha, ...parents] of steps) {
    const files = new Map<string, Lines>();
    for (const parent of parents) {
      for (const [file, known] of states.get(parent) ?? []) {
        const from = blobAt(parent, file);
        if (!from) continue;
        // A copy can be all that is left of the file later, also under yet another name.
        const targets = new Set(newNamesOf(repoRoot, parent, sha, file, added.get(sha) ?? []));
        if (blobAt(sha, file)) targets.add(file);
        // The caller knows that `name` is the file, also where it is a copy.
        if (blobAt(sha, name) && !blobAt(parent, name)) targets.add(name);
        for (const target of targets) {
          const to = blobAt(sha, target);
          if (!to) continue;
          const moved = from === to || known.size === 0 ? known : moveLines(known, blobHunksOf(repoRoot, from, to));
          const combined = new Map<number, Set<string>>();
          mergeLines(combined, files.get(target) ?? new Map());
          mergeLines(combined, moved);
          files.set(target, combined);
        }
      }
    }
    if (files.size > 0) states.set(sha, files);
  }
  return states.get(tip)?.get(name);
}

/**
 * Whether `tip` still has a list entry that a dropped commit added, with another text. Each pair is a hunk of `tip` and the one of the
 * commit in the same place, both against the leader. Two entries such as `- fast` and `- slow` have nothing in common, and only the
 * history tells an edit from an own new entry.
 */
export function hasEditedEntryOf(
  repoRoot: string, commit: string, path: string, tip: string, name: string, pairs: ReadonlyArray<readonly [Place, Place]>,
): boolean {
  const lines = new Map<number, Set<string>>();
  for (const [, theirs] of pairs) {
    const replaced = new Set(linesWith(theirs, '-').map(withoutComma));
    linesWith(theirs, '+').forEach((line, i) => {
      if (isEntry(line) && !replaced.has(withoutComma(line))) addLines(lines, theirs.to + i, line);
    });
  }
  if (lines.size === 0) return false;
  const kept = linesSince(repoRoot, commit, path, lines, tip, name) ?? new Map<number, Set<string>>();
  return pairs.some(([mine]) => linesWith(mine, '+').some((line, i) => {
    const dropped = kept.get(mine.to + i);
    return dropped !== undefined && line !== '' && Array.from(dropped).some((text) => line !== text);
  }));
}

/**
 * Whether `tip` still has a setting that a dropped commit added, with another value. The pairs are those of hasEditedEntryOf(). A worker
 * that took the removal of the setting and set the name again later has its own setting. Where the history does not have the file all the
 * way, the equal name decides.
 */
export function hasEditedSettingOf(
  repoRoot: string, commit: string, path: string, tip: string, name: string, pairs: ReadonlyArray<readonly [Place, Place]>,
): boolean {
  const same = pairs.filter(([mine, theirs]) => setsTheSame(mine, theirs));
  if (same.length === 0) return false;
  const lines = new Map<number, Set<string>>();
  for (const [, theirs] of same) {
    linesWith(theirs, '+').forEach((line, i) => {
      if (settingOf(line) !== undefined) addLines(lines, theirs.to + i, line);
    });
  }
  const kept = linesSince(repoRoot, commit, path, lines, tip, name);
  if (!kept) return true;
  return same.some(([mine]) => linesWith(mine, '+').some((line, i) => {
    const dropped = kept.get(mine.to + i);
    return dropped !== undefined && Array.from(dropped).some((text) => line !== text && settingOf(line) === settingOf(text));
  }));
}
