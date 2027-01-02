import { blobHunksOf, withoutComments } from './line-history.js';
import { JOINED_HISTORY, SYMLINK_MODE, changedPaths, entryAt, git, renamesSince } from './undone-change.js';

/**
 * What a held worker had when it was recorded, and in each of its commits after it rewrote its branch, the last one first. Only what it had
 * since it got `commit` counts: the one before, such as an earlier squash, cannot have kept or taken back anything of it.
 */
function statesOf(repoRoot: string, tip: string, commit: string): string[] {
  const states = [tip];
  for (const line of git(repoRoot, 'log', '--first-parent', '--no-show-signature', '--format=%P%x00%s', tip).toString('utf-8').split('\n')) {
    const [parents, subject] = line.split('\0');
    const saved = parents!.split(' ')[0];
    if (subject !== JOINED_HISTORY || !saved) break;
    states.push(saved);
  }
  if (states.length === 1) return states;
  const since = new Set(git(repoRoot, 'rev-list', '--ancestry-path', `${commit}..${tip}`).toString('utf-8').split('\n'));
  return states.filter((state) => state === tip || state === commit || since.has(state));
}

/** Finds a file of the version before `commit` in each of these commits, also where one renamed it and then has another file at its old path. */
function entriesIn(repoRoot: string, commit: string, shas: string[]): (path: string) => Array<ReturnType<typeof entryAt>> {
  const renames = new Map<string, ReturnType<typeof renamesSince>>();
  return (path) => shas.map((sha) => {
    if (!renames.has(sha)) renames.set(sha, renamesSince(repoRoot, `${commit}^`, sha));
    return [...(renames.get(sha)!.get(path) ?? []), path].map((name) => entryAt(repoRoot, sha, name)).find((entry) => entry !== undefined);
  });
}

/** The numbers of the lines of one file version that another does not have. */
function lacked(repoRoot: string, from: string, to: string): Set<number> {
  const lines = new Set<number>();
  for (const { start, end } of blobHunksOf(repoRoot, from, to)) for (let line = start; line < end; line += 1) lines.add(line);
  return lines;
}

/** The same for a version of the worker, where a line that only got another comment in its place is still there. */
function takenOut(repoRoot: string, from: string, to: string): Set<number> {
  const lines = new Set<number>();
  for (const { start, end, text } of blobHunksOf(repoRoot, from, to)) {
    const codeWith = (sign: string): string[] => text.split('\n').filter((line) => line.startsWith(sign)).map((line) => withoutComments(line.slice(1)).trim());
    const added = codeWith('+');
    const removed = codeWith('-');
    for (let line = start; line < end; line += 1) {
      const code = removed[line - start];
      const at = code ? added.indexOf(code) : -1;
      if (at < 0) lines.add(line);
      else added.splice(at, 1);
    }
  }
  return lines;
}

/**
 * Whether merging the worker into the leader would remove a line or a file that this commit removed, and the worker never had it back since
 * it was held. `tip` is the one of carryingTipAt(), so a worker that took the line back and then removed it in a commit of its own is not
 * held for it. A worker that removed the whole file did not keep the removal of a line in it.
 */
export function keepsRemovalOf(repoRoot: string, commit: string, tip: string, bases: string[], leaderSha: string): boolean {
  const changes = Array.from(changedPaths(repoRoot, `${commit}^`, commit));
  const files = changes.filter(([, { from }]) => from.mode.startsWith('100'));
  // Symlinks and submodules have no lines: only the whole entry can be removed.
  const links = changes.filter(([, { from, to }]) => (from.mode === SYMLINK_MODE || from.mode === '160000') && to.mode === '000000');
  if ((files.length === 0 && links.length === 0) || bases.length === 0) return false;
  const states = statesOf(repoRoot, tip, commit);
  const othersAt = entriesIn(repoRoot, commit, [leaderSha, ...bases]);
  let renames: Map<string, Set<string>> | undefined;
  const renamed = (path: string): Set<string> | undefined => (renames ??= renamesSince(repoRoot, `${commit}^`, tip)).get(path);
  const keepsFile = files.some(([path, { from, to }]) => {
    const others = othersAt(path);
    if (others.some((entry) => !entry?.mode.startsWith('100'))) return false;
    if (!to.mode.startsWith('100')) {
      return states.every((state) => entryAt(repoRoot, state, path) === undefined)
        // A worker that has the file under a new name did not keep its removal.
        && renamed(path) === undefined;
    }
    const left = lacked(repoRoot, from.sha, to.sha);
    for (const entry of others) for (const line of lacked(repoRoot, from.sha, entry!.sha)) left.delete(line);
    if (left.size === 0) return false;
    const names = [...(renamed(path) ?? []), path];
    const seen = new Set<string>();
    for (const state of states) {
      const entry = names.map((name) => entryAt(repoRoot, state, name)).find((found) => found?.mode.startsWith('100'));
      if (!entry) return false;
      if (seen.has(entry.sha)) continue;
      seen.add(entry.sha);
      const gone = takenOut(repoRoot, from.sha, entry.sha);
      for (const line of left) if (!gone.has(line)) left.delete(line);
      if (left.size === 0) return false;
    }
    return true;
  });
  const keepsLink = links.some(([path, { from }]) => {
    const others = othersAt(path);
    if (others.some((entry) => entry?.mode !== from.mode)) return false;
    return states.every((state) => entryAt(repoRoot, state, path) === undefined)
      // A worker that has the entry under a new name did not keep its removal.
      && renamed(path) === undefined;
  });
  return keepsFile || keepsLink;
}

/**
 * Whether `tip` still has a file-mode change of this commit on a file whose other versions have the mode before it.
 * `tip` is the one of carryingTipAt(), so a worker that changed the mode back and set it again in a commit of its own is not held for it.
 */
export function keepsModeChangeOf(repoRoot: string, commit: string, tip: string, bases: string[], leaderSha: string): boolean {
  const changes = Array.from(changedPaths(repoRoot, `${commit}^`, commit))
    .filter(([, { from, to }]) => from.mode !== to.mode && from.mode.startsWith('100') && to.mode.startsWith('100'));
  if (changes.length === 0 || bases.length === 0) return false;
  const states = statesOf(repoRoot, tip, commit);
  const othersAt = entriesIn(repoRoot, commit, [leaderSha, ...bases]);
  let renames: Map<string, Set<string>> | undefined;
  return changes.some(([path, { from, to }]) => {
    const others = othersAt(path);
    if (others.some((entry) => entry?.mode !== from.mode)) return false;
    const names = [...((renames ??= renamesSince(repoRoot, `${commit}^`, tip)).get(path) ?? []), path];
    return states.every((state) => {
      const entry = names.map((name) => entryAt(repoRoot, state, name)).find((found) => found?.mode.startsWith('100'));
      return entry?.mode === to.mode;
    });
  });
}
