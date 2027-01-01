// Whether a worker still has lines of a dropped leader commit that it copied to another place, judged from its history.
import { followedLinesIn, followLines, hasCall, isStillLine, KEYWORDS, linesSince, topicsOf } from './line-history.js';
import {
  addedByFile, addedLines, changedPaths, entryAt, git, GITLINK_MODE, hasLine, hunksOf, isTelling, pathOfHeader, renamesSince, SYMLINK_MODE,
} from './undone-change.js';

/** Many files import the same, so such a line does not show where it came from. */
const IMPORT_LINE = /^(?:import|from|use|using|require|#include|export\b.*\bfrom)\b/;

/** A short line that only opens or closes a block, such as `done` or `</ul>`. Many files have the same. */
const BLOCK_EDGE = /^(?:(?:done|fi|esac|then|begin|end|endif|pass|EOF);?|<\/?[a-z][a-z0-9]*>)$/;

/** The targets of all symlinks in a commit. The search for lines leaves links out. */
const linkTargets = (repoRoot: string, sha: string): Set<string> => {
  const links = git(repoRoot, 'ls-tree', '-r', '-z', '--full-tree', sha).toString('utf-8').split('\0').filter((entry) => entry.startsWith(`${SYMLINK_MODE} `));
  const blobs = new Set(links.map((entry) => entry.slice(0, entry.indexOf('\t')).split(' ')[2]!));
  return new Set(Array.from(blobs, (blob) => git(repoRoot, 'cat-file', 'blob', blob).toString('utf-8').trim()));
};

/**
 * Whether the change `base..tip` adds a line that the worker copied to another place while it had this commit, also a single one, and also if
 * it edited the line before or the copy later, or copied the copy again. The history shows it: a commit of the worker adds the line there while the file of this commit has it. The
 * same line written after the worker took the removal is its own. The worker can have renamed the file first. A line that the leader still has is not withdrawn. One that the repository
 * had before this commit, that imports something, or that has only keywords, such as `return undefined;`, says nothing.
 */
export function copiesLinesOf(repoRoot: string, commit: string, base: string, leaderSha: string, tip: string): boolean {
  const canTell = (line: string): boolean => !IMPORT_LINE.test(line) && (isTelling(line)
    ? (line.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu) ?? []).some((word) => !KEYWORDS.has(word))
    : (topicsOf(line).size > 0 || hasCall(line)) && !BLOCK_EDGE.test(line));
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
  const editedIn = (sha: string): string[] => {
    followed ??= followLines(repoRoot, commit, new Map(files.map(({ path, lines }) => {
      const telling = new Set(lines);
      return [path, new Map(hunksOf(repoRoot, `${commit}^`, commit, path).flatMap(({ to, text }) => (
        text.split('\n').filter((line) => line.startsWith('+')).map((line, i) => [to + i, line.slice(1).trim()] as const)
      )).filter(([, line]) => telling.has(line)))];
    })), tip);
    return Array.from(followed.get(sha) ?? []).flatMap(([path, places]) => (
      Array.from(places, ([place, first]) => ({ line: linesOf(sha, path)[place - 1], first }))
        .flatMap(({ line, first }) => (line !== undefined && line !== first && canTell(line) ? [line] : []))
    ));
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
        .some(({ line, first }) => line !== copied.get(first) && isWithdrawn(copied.get(first)!));
    })) return true;
    const places = followLines(repoRoot, sha, new Map([[path, lines]]), tip);
    return history.some(([later, ...parents]) => {
      const now = new Map<string, string>();
      for (const from of parents) {
        for (const [file, left] of places.get(from) ?? []) {
          for (const [place, first] of left) {
            const line = linesOf(from, file)[place - 1];
            if (line !== undefined && canTell(line) && isStillLine(line, first) && isWithdrawn(line)) now.set(line, copied.get(first)!);
          }
        }
      }
      return now.size > 0 && addedIn(later, parents).some(([target, added]) => {
        const again = new Map(Array.from(now).filter(([line]) => added.has(line)));
        return again.size > 0 && keepsEdited(parents[0]!, later, target, again);
      });
    });
  };
  return history.some(([sha, ...parents]) => addedIn(sha, parents).some(([target, lines]) => {
    const copied = new Set(files.flatMap(({ path, lines: dropped }) => dropped.filter((line) => (
      lines.has(line) && parents.some((parent) => namesIn(parent, path).some((name) => linesOf(parent, name).includes(line)))
    ))));
    for (const line of parents.flatMap(editedIn)) if (lines.has(line)) copied.add(line);
    return copied.size > 0
      && (Array.from(copied).some((line) => added.has(line) && isWithdrawn(line)) || keepsEdited(parents[0]!, sha, target, new Map(Array.from(copied, (line) => [line, line]))));
  }));
}
