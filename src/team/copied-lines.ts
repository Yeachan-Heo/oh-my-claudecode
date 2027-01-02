// Whether a worker still has lines of a dropped leader commit that it copied to another place, judged from its history.
import { callsAcrossLines, editedMovesOf, followedLinesIn, followLines, hasCall, isEntry, isStillLine, KEYWORDS, linesSince, settingOf, topicsOf } from './line-history.js';
import {
  addedByFile, addedLines, changedPaths, entryAt, git, GITLINK_MODE, hasLine, hunksOf, isTelling, pathOfHeader, renamesSince, SYMLINK_MODE,
} from './undone-change.js';

/** Many files import the same, so such a line does not show where it came from. */
const IMPORT_LINE = /^(?:import|from|use|using|require|#include|export\b.*\bfrom)\b/;

/** A short line that only opens or closes a block, such as `done` or `</ul>`. Many files have the same. */
const BLOCK_EDGE = /^(?:(?:done|fi|esac|then|begin|end|endif|pass|EOF);?|<\/?[a-z][a-z0-9]*>)$/;

/** Whether a line is an entry of a list or sets a value, and has more than keywords: also one with a single letter or number, such as `- x`. */
const isShortEntry = (line: string): boolean => (
  (isEntry(line) || settingOf(line) !== undefined) && (line.match(/[\p{L}\p{N}_$]+/gu) ?? []).some((word) => !KEYWORDS.has(word))
);

/** Whether a line says where it came from: it does not import something and has more than keywords or the edge of a block. */
const canTell = (line: string): boolean => !IMPORT_LINE.test(line) && (isTelling(line)
  ? (line.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu) ?? []).some((word) => !KEYWORDS.has(word))
  : (topicsOf(line).size > 0 || hasCall(line) || isShortEntry(line)) && !BLOCK_EDGE.test(line));

/** The targets of all symlinks in a commit. The search for lines leaves links out. */
const linkTargets = (repoRoot: string, sha: string): Set<string> => {
  const links = git(repoRoot, 'ls-tree', '-r', '-z', '--full-tree', sha).toString('utf-8').split('\0').filter((entry) => entry.startsWith(`${SYMLINK_MODE} `));
  const blobs = new Set(links.map((entry) => entry.slice(0, entry.indexOf('\t')).split(' ')[2]!));
  return new Set(Array.from(blobs, (blob) => git(repoRoot, 'cat-file', 'blob', blob).toString('utf-8').trim()));
};

/**
 * Whether the change `base..tip` adds a line that the worker copied to another place while it had this commit, also a single one, and also if
 * it edited the line before, with the move or in the copy later, or copied the copy again. The history shows it: a commit of the worker adds the line there while the file of this commit has it. The
 * same line written after the worker took the removal is its own. The worker can have renamed the file first. A line that the leader still has is not withdrawn. One that the repository
 * had before this commit, that imports something, or that has only keywords, such as `return undefined;`, says nothing. With `left`, only
 * these lines count as kept: the worker rewrote its branch after `tip`, and they are what it still adds.
 */
export function copiesLinesOf(
  repoRoot: string, commit: string, base: string, leaderSha: string, tip: string, left?: ReadonlySet<string>,
): boolean {
  const files = Array.from(changedPaths(repoRoot, `${commit}^`, commit).keys()).flatMap((path) => (
    Array.from(addedByFile(repoRoot, `${commit}^`, commit, 0, [path]).values(), (hunks) => ({ path, lines: hunks.flat().filter(canTell) }))
  )).filter(({ lines }) => lines.length > 0);
  if (files.length === 0) return false;
  const added = new Set(addedLines(repoRoot, base, tip).flat(2));
  const withdrawn = new Map<string, boolean>();
  let targets: Array<Set<string>> | undefined;
  const isLinked = (line: string): boolean => (
    (targets ??= [`${commit}^`, leaderSha].map((sha) => linkTargets(repoRoot, sha))).some((found) => found.has(line))
  );
  const isWithdrawn = (line: string): boolean => {
    if (!withdrawn.has(line)) withdrawn.set(line, !hasLine(repoRoot, `${commit}^`, line) && !hasLine(repoRoot, leaderSha, line) && !isLinked(line));
    return withdrawn.get(line)!;
  };
  const isLeft = (line: string): boolean => left === undefined || (left.has(line) && canTell(line) && isWithdrawn(line));
  const contents = new Map<string, string[]>();
  const linesOf = (sha: string, path: string): string[] => {
    const key = `${sha}:${path}`;
    let content = contents.get(key);
    if (!content) {
      const entry = entryAt(repoRoot, sha, path);
      const text = entry && entry.mode !== GITLINK_MODE ? git(repoRoot, 'cat-file', 'blob', entry.sha).toString('utf-8') : '';
      content = text.split('\n').map((own) => own.trim());
      contents.set(key, content);
    }
    return content;
  };
  // What the lines are in each later commit, where the worker edited them in their file before it copied them.
  let followed: ReturnType<typeof followLines> | undefined;
  const followedIn = (sha: string): Array<{ at: string; path: string; line: string; first: string }> => {
    followed ??= followLines(repoRoot, commit, new Map(files.map(({ path, lines }) => {
      const telling = new Set(lines);
      return [path, new Map(hunksOf(repoRoot, `${commit}^`, commit, path).flatMap(({ to, text }) => (
        text.split('\n').filter((line) => line.startsWith('+')).map((line, i) => [to + i, line.slice(1).trim()] as const)
      )).filter(([, line]) => telling.has(line)))];
    })), tip);
    return Array.from(followed.get(sha) ?? []).flatMap(([path, places]) => (
      Array.from(places, ([place, first]) => ({ line: linesOf(sha, path)[place - 1], first }))
        .flatMap(({ line, first }) => (line !== undefined && canTell(line) ? [{ at: sha, path, line, first }] : []))
    ));
  };
  const editedIn = (sha: string): string[] => followedIn(sha).filter(({ line, first }) => line !== first).map(({ line }) => line);
  const counts = new Map<string, Map<string, number>>();
  const countsIn = (sha: string, path: string): Map<string, number> => {
    const key = `${sha}:${path}`;
    let found = counts.get(key);
    if (!found) {
      found = new Map();
      for (const line of linesOf(sha, path)) found.set(line, (found.get(line) ?? 0) + 1);
      counts.set(key, found);
    }
    return found;
  };
  // Which of these lines of its parents a commit took out of their file, and the lines that it added to another file in their place.
  const takenOut = <L extends { at: string; path: string; line: string }>(sha: string, lines: L[]): L[] => (
    lines.filter(({ at, path, line }) => (countsIn(sha, path).get(line) ?? 0) < (countsIn(at, path).get(line) ?? 0))
  );
  const movedTo = (parent: string, sha: string, header: string, gone: Array<{ path: string; line: string }>, lines: Set<string>): Array<[string, string]> => {
    if (gone.length === 0) return [];
    const target = pathOfHeader(repoRoot, parent, sha, header);
    return Array.from(editedMovesOf(gone.filter(({ path }) => path !== target).map(({ line }) => line), lines)).filter(([line]) => canTell(line));
  };
  // Whether a commit adds the line to a file beside the followed lines that it edited there: a copy made in the commit of the edit.
  const addsCopy = (parent: string, sha: string, header: string, line: string, places: Map<string, ReadonlyMap<number, string>> | undefined): boolean => {
    const path = pathOfHeader(repoRoot, parent, sha, header);
    if (path === undefined) return false;
    const count = (at: string): number => linesOf(at, path).filter((other) => other === line).length;
    const edited = Array.from(places?.get(path)?.keys() ?? []).filter((place) => linesOf(sha, path)[place - 1] === line).length;
    return count(sha) - count(parent) > edited;
  };
  // The worker can have renamed the file before it copied the line.
  const names = new Map<string, Map<string, Set<string>>>();
  const namesIn = (sha: string, path: string): string[] => {
    if (!names.has(sha)) names.set(sha, renamesSince(repoRoot, commit, sha));
    return [path, ...(names.get(sha)!.get(path) ?? [])];
  };
  const history = git(repoRoot, 'rev-list', '--parents', '--ancestry-path', `${commit}..${tip}`, `^${leaderSha}`).toString('utf-8').split('\n').filter(Boolean)
    .map((entry) => entry.split(' ') as [string, ...string[]]);
  // The lines that a commit adds to each file. A merge adds only what none of its parents has.
  const additions = new Map<string, Array<[string, Set<string>]>>();
  const addedIn = (sha: string, parents: string[]): Array<[string, Set<string>]> => {
    let found = additions.get(sha);
    if (!found) {
      const [first, ...others] = parents.map((parent) => addedByFile(repoRoot, parent, sha));
      found = Array.from(first ?? [], ([target, hunks]) => {
        const inOthers = others.map((other) => new Set(other.get(target)?.flat()));
        return [target, new Set(hunks.flat().filter((line) => inOthers.every((other) => other.has(line))))];
      });
      additions.set(sha, found);
    }
    return found;
  };
  // Whether `tip` still has an edited form of one of these lines, which `sha` added to the file, there or in a later copy of it. Each line
  // has the text with which the first copy was made.
  const seen = new Set<string>();
  const keepsEdited = (parent: string, sha: string, header: string, copied: Map<string, string>): boolean => {
    const path = pathOfHeader(repoRoot, parent, sha, header);
    const key = JSON.stringify([sha, path, ...copied]);
    if (path === undefined || seen.has(key)) return false;
    seen.add(key);
    const lines = new Map<number, string>();
    for (const { to, text } of hunksOf(repoRoot, parent, sha, path)) {
      text.split('\n').filter((line) => line.startsWith('+')).forEach((line, i) => {
        if (copied.has(line.slice(1).trim())) lines.set(to + i, line.slice(1).trim());
      });
    }
    if ([path, ...(renamesSince(repoRoot, sha, tip).get(path) ?? [])].some((name) => {
      const kept = linesSince(repoRoot, sha, path, lines, tip, name);
      return kept !== undefined && kept.size > 0 && followedLinesIn(hunksOf(repoRoot, base, tip, name), kept)
        .some(({ line, first }) => line !== copied.get(first) && isWithdrawn(copied.get(first)!) && isLeft(line));
    })) return true;
    const places = followLines(repoRoot, sha, new Map([[path, lines]]), tip);
    return history.some(([later, ...parents]) => {
      const now = new Map<string, string>();
      const same = new Map<string, string>();
      const before: Array<{ at: string; path: string; line: string }> = [];
      for (const from of [later, ...parents]) {
        for (const [file, left] of places.get(from) ?? []) {
          for (const [place, first] of left) {
            const line = linesOf(from, file)[place - 1];
            if (line === undefined || !canTell(line) || !isStillLine(line, first) || !isWithdrawn(line)) continue;
            (from === later ? same : now).set(line, copied.get(first)!);
            if (from !== later) before.push({ at: from, path: file, line });
          }
        }
      }
      const gone = takenOut(later, before);
      return now.size + same.size > 0 && addedIn(later, parents).some(([target, added]) => {
        const again = new Map([
          ...movedTo(parents[0]!, later, target, gone, added).map(([line, old]) => [line, now.get(old)!] as const),
          ...Array.from(same).filter(([line]) => added.has(line) && addsCopy(parents[0]!, later, target, line, places.get(later))),
          ...Array.from(now).filter(([line]) => added.has(line)),
        ]);
        return again.size > 0 && keepsEdited(parents[0]!, later, target, again);
      });
    });
  };
  return history.some(([sha, ...parents]) => {
    const gone = takenOut(sha, parents.flatMap(followedIn));
    return addedIn(sha, parents).some(([target, lines]) => {
      const copied = new Set(files.flatMap(({ path, lines: dropped }) => dropped.filter((line) => (
        lines.has(line) && parents.some((parent) => namesIn(parent, path).some((name) => linesOf(parent, name).includes(line)))
      ))));
      for (const line of parents.flatMap(editedIn)) if (lines.has(line)) copied.add(line);
      for (const [line] of movedTo(parents[0]!, sha, target, gone, lines)) copied.add(line);
      for (const line of editedIn(sha)) {
        if (lines.has(line) && !copied.has(line) && addsCopy(parents[0]!, sha, target, line, followed!.get(sha))) copied.add(line);
      }
      return copied.size > 0
        && (Array.from(copied).some((line) => added.has(line) && isWithdrawn(line) && isLeft(line)) || keepsEdited(parents[0]!, sha, target, new Map(Array.from(copied, (line) => [line, line]))));
    });
  });
}

/** Whether the file has these two lines one below the other. */
function hasLinesTogether(repoRoot: string, sha: string, path: string, line: string, next: string): boolean {
  const entry = entryAt(repoRoot, sha, path);
  if (!entry || entry.mode === GITLINK_MODE || entry.mode === SYMLINK_MODE) return false;
  const content = git(repoRoot, 'cat-file', 'blob', entry.sha).toString('utf-8').split('\n').map((own) => own.trim());
  return content.some((own, i) => own === line && content[i + 1] === next);
}

/**
 * Whether `tip` adds an edited form of a line of this commit, by the history of `heldTip`. The worker had that tip when it was held, and
 * then rewrote its branch: its own history no longer leads from the dropped line to the edited one, or to a copy in another place.
 */
export function keepsEditedLinesOf(repoRoot: string, commit: string, heldTip: string, bases: string[], leaderSha: string, tip: string): boolean {
  const starts = new Map(Array.from(changedPaths(repoRoot, `${commit}^`, commit).keys(), (path) => [
    path,
    new Map(hunksOf(repoRoot, `${commit}^`, commit, path).flatMap(({ to, text }) => (
      text.split('\n').filter((line) => line.startsWith('+')).map((line, i) => [to + i, line.slice(1).trim()] as const)
    ))),
  ] as const).filter(([, lines]) => lines.size > 0));
  if (starts.size === 0) return false;
  const edited = new Set<string>();
  // Calls over two lines whose first line alone says nothing, such as `new` above `Slow;`.
  const split: Array<readonly [line: string, next: string]> = [];
  for (const [path, places] of followLines(repoRoot, commit, starts, heldTip).get(heldTip) ?? []) {
    const entry = entryAt(repoRoot, heldTip, path);
    // The target of a symlink is no line: keepsOpaqueFileOf() compares the whole entry.
    if (!entry || entry.mode === GITLINK_MODE || entry.mode === SYMLINK_MODE) continue;
    const content = git(repoRoot, 'cat-file', 'blob', entry.sha).toString('utf-8').split('\n');
    for (const [place, first] of places) {
      const line = content[place - 1]?.trim();
      if (line !== undefined && line !== first && canTell(line) && isStillLine(line, first)
        && !hasLine(repoRoot, `${commit}^`, line) && !hasLine(repoRoot, leaderSha, line)) edited.add(line);
      const next = content[place]?.trim();
      if (line !== undefined && next !== undefined && line !== first && !canTell(line) && isStillLine(line, first) && callsAcrossLines(line, next)
        && ![`${commit}^`, leaderSha].some((sha) => hasLinesTogether(repoRoot, sha, path, line, next))) split.push([line, next]);
    }
  }
  const left = new Set(bases.flatMap((base) => addedLines(repoRoot, base, tip).flat(2)));
  if (split.some(([line, next]) => (left.has(line) || left.has(next)) && bases.some((base) => (
    Array.from(changedPaths(repoRoot, base, tip).keys()).some((path) => hasLinesTogether(repoRoot, tip, path, line, next))
  )))) return true;
  return Array.from(edited).some((line) => left.has(line)) || (left.size > 0 && copiesLinesOf(repoRoot, commit, commit, leaderSha, heldTip, left));
}
