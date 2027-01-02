// Whether a worker gave back what it had of a commit, in a file where no line can show it.
import { git, JOINED_HISTORY } from './undone-change.js';

/** The name that this commit renamed to `name`. A merge is compared with its first parent. */
function renamedFrom(repoRoot: string, sha: string, name: string): string | undefined {
  const fields = git(
    repoRoot, 'log', '-1', '--no-show-signature', '--first-parent', '--diff-merges=first-parent', '--format=', '-M', '-l0', '--diff-filter=R', '--name-status', '-z', '--ignore-submodules=none', sha,
  ).toString('utf-8').split('\0').filter(Boolean);
  for (let i = 0; i + 2 < fields.length; i += 3) if (fields[i + 2] === name) return fields[i + 1];
  return undefined;
}

/**
 * Whether the worker's own commits up to `tip` gave the file that is at `name` now one of these contents again, after it had the one of `commit`.
 * Its history is followed back through renames: what happened at a name before the file came there was another file. A merge of the leader brings
 * in commits that did so as well: they are behind the second parent. In a tip that joins two histories of the worker, that is its later one.
 */
export function tookBack(repoRoot: string, commit: string, tip: string, name: string, contents: string[]): boolean {
  let current = name;
  const gaveBack = (after: string, last: string): boolean => {
    for (let end = last; ;) {
      const lines = git(
        repoRoot, '--literal-pathspecs', 'log', '--no-show-signature', '--first-parent', '--diff-merges=first-parent', '--format=%H', '--raw', '--no-abbrev', '--no-renames',
        '--ignore-submodules=none', `${after}..${end}`, '--', current,
      ).toString('utf-8').split('\n').filter(Boolean);
      let sha = '';
      let source: string | undefined;
      for (const line of lines) {
        if (!line.startsWith(':')) {
          sha = line;
          continue;
        }
        const [from, , , content] = line.slice(1).split(' ');
        if (contents.includes(content!)) return true;
        source = from === '000000' ? renamedFrom(repoRoot, sha, current) : undefined;
        if (source !== undefined) break;
      }
      if (source === undefined) return false;
      current = source;
      end = `${sha}^`;
    }
  };
  for (let at = tip; ;) {
    const [parents, subject] = git(repoRoot, 'log', '-1', '--no-show-signature', '--format=%P%n%s', at).toString('utf-8').split('\n');
    const [saved, later] = parents!.split(' ');
    if (subject !== JOINED_HISTORY || !saved || !later) return gaveBack(commit, at);
    // The worker got the commit after the earlier history, which cannot have given anything of it back.
    if (git(repoRoot, 'rev-list', '--max-count=1', commit, `^${saved}`).length > 0) return gaveBack(commit, later);
    if (gaveBack(saved, later)) return true;
    at = saved;
  }
}
