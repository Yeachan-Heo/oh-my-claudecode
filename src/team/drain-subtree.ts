import { DrainTimeout } from './drain-git.js';

/** Include implicit directory-rename destinations when merge-tree has no preview. */
export async function addDirectoryRenameCandidates(
  run: (cwd: string, args: string[]) => Promise<string>,
  mergerPath: string,
  leaderSha: string,
  workerSha: string,
  candidates: Set<string>,
  deadline: number,
): Promise<void> {
  const checkDeadline = () => {
    if (Date.now() >= deadline) throw new DrainTimeout();
  };
  checkDeadline();
  const bases = await run(mergerPath, ['merge-base', '--all', leaderSha, workerSha]);
  checkDeadline();
  // Keep the incoming names fixed: inferred destinations must not cascade
  // through another rename. Use committed renames, never filesystem entries.
  const names = [...candidates];
  for (const base of bases.trim().split(/\s+/)) {
    if (!base) continue;
    const changes = await run(mergerPath, [
      'diff', '--name-status', '-z', '--find-renames', '--diff-filter=R', base, leaderSha, '--',
    ]);
    checkDeadline();
    const fields = changes.split('\0');
    for (let i = 0; i + 2 < fields.length; i += 3) {
      checkDeadline();
      const source = fields[i + 1].split('/').slice(0, -1);
      const destination = fields[i + 2].split('/').slice(0, -1);
      // A renamed file establishes a directory mapping; unchanged trailing
      // directories also establish the corresponding ancestor mappings.
      while (source.length) {
        checkDeadline();
        const from = `${source.join('/')}/`;
        const to = destination.length ? `${destination.join('/')}/` : '';
        if (from !== to) {
          for (const name of names) {
            checkDeadline();
            if (name.startsWith(from)) candidates.add(to + name.slice(from.length));
          }
        }
        if (source.pop() !== destination.pop()) break;
      }
    }
  }
}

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
  const rawOptions = await run(cwd, ['config', '--default', '', '--get', `branch.${branch}.mergeOptions`]);
  checkDeadline();
  const options = rawOptions.replace(/['"]/g, '');
  // Git parses branch.<name>.mergeOptions as merge arguments, so any explicit
  // strategy there overrides pull.twohead. Otherwise pull.twohead supplies the
  // default strategy (its last configured value wins, as in git config --get).
  const strategies = [...options.matchAll(/(?:^|\s)(?:-s\s*|--strategy(?:=|\s+))([^\s]+)/g)].map(match => match[1]);
  if (strategies.length === 0) {
    const twohead = await run(cwd, ['config', '--default', '', '--get', 'pull.twohead']);
    checkDeadline();
    // Git splits pull.twohead on whitespace and tries each strategy in order.
    // A later strategy can still run when an earlier one fails.
    strategies.push(...twohead.replace(/['"]/g, '').trim().split(/\s+/).filter(Boolean));
  }
  // Git accepts subtree as either a strategy or a strategy option, with an
  // optional explicit prefix for the latter, including quoted arguments.
  const subtree = strategies.includes('subtree') ||
    /(?:^|\s)(?:-X\s*|--strategy-option(?:=|\s+))subtree(?:=\S+)?(?:\s|$)/.test(options);
  if (!subtree) return;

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
