import { DrainTimeout } from './drain-git.js';

/** Include checkout destinations that merge-tree cannot predict for subtree merges. */
export async function addSubtreeCandidates(
  run: (cwd: string, args: string[]) => Promise<string>,
  cwd: string,
  leaderRef: string,
  leaderSha: string,
  workerSha: string,
  candidates: Set<string>,
  deadline: number,
): Promise<void> {
  const checkDeadline = () => {
    if (Date.now() >= deadline) throw new DrainTimeout();
  };
  checkDeadline();
  const branch = leaderRef.replace(/^refs\/heads\//, '');
  const options = await run(cwd, ['config', '--default', '', '--get', `branch.${branch}.mergeOptions`]);
  checkDeadline();
  // Git accepts subtree as either a strategy or a strategy option, with an
  // optional explicit prefix for the latter, including quoted arguments.
  if (!/(?:^|\s)(?:(?:-s\s*|--strategy(?:=|\s+))subtree|(?:-X\s*|--strategy-option(?:=|\s+))subtree(?:=\S+)?)(?:\s|$)/.test(options.replace(/['"]/g, ''))) return;

  // Subtree's alignment heuristic can push the incoming tree under a leader
  // directory, or strip an incoming directory. Enumerate committed prefixes,
  // not filesystem entries: unrelated untracked files are never candidates.
  // Keep the original names fixed so mapped paths are not mapped a second time.
  const names = [...candidates];
  for (const [tip, push] of [[leaderSha, true], [workerSha, false]] as const) {
    const directories = await run(cwd, ['ls-tree', '-r', '-d', '--name-only', '-z', tip]);
    checkDeadline();
    for (const directory of directories.split('\0')) {
      checkDeadline();
      if (!directory) continue;
      const prefix = `${directory}/`;
      for (const name of names) {
        checkDeadline();
        if (push) candidates.add(prefix + name);
        else if (name.startsWith(prefix)) candidates.add(name.slice(prefix.length));
      }
    }
  }
}
