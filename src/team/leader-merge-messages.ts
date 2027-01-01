// Messages to the leader about workers that are not merged.



export interface Lookalike {
  workerCommit: string;
  undoneCommit: string;
}

export function formatLeaderBlockedMessage(input: {
  workerName: string;
  workerBranch: string;
  leaderBranch: string;
  worktreePath?: string;
  detail: string;
}): string {
  const where = input.worktreePath
    ? `your worktree at \`${input.worktreePath}\` refused the update`
    : 'the leader branch could not take the update';
  return [
    `## Auto-merge waiting: ${input.workerName} is not in your branch yet`,
    '',
    `\`${input.workerBranch}\` is ready to merge into \`${input.leaderBranch}\`, but ${where}:`,
    '',
    '```',
    input.detail,
    '```',
    '',
    'Nothing was changed. The merge is retried with a growing delay and lands once the blocker is gone.',
  ].join('\n');
}

export function formatWorkerWithdrawnMessage(input: {
  workerName: string;
  workerBranch: string;
  leaderBranch: string;
}): string {
  return [
    `## Auto-merge held: ${input.workerName} still contains commits undone on the leader`,
    '',
    `\`${input.workerBranch}\` still contains commits or changes that were merged into or committed on \`${input.leaderBranch}\` and then undone on the leader.`,
    'New commits on this branch are not being merged while it still contains them.',
    '',
    'To resolve it, either:',
    `- restore the undone commits on \`${input.leaderBranch}\` (a cherry-pick or rebased copy with a new id counts), or`,
    `- move ${input.workerName}'s own newer commits onto the current \`${input.leaderBranch}\` without the undone commits:`,
    `  \`git rebase --onto ${input.leaderBranch} <last undone commit>\``,
    `  A plain \`git rebase\` onto \`${input.leaderBranch}\` copies the undone commits to new ids and keeps this worker held.`,
    `- if a commit on \`${input.workerBranch}\` combines dropped leader work with its own changes (for example after \`git reset --soft\`), remove the dropped work from that branch before merging.`,
    '',
    `To get the undone change back through ${input.workerName} on purpose, restore it on \`${input.leaderBranch}\`; merging then resumes without dropping it from the worker branch.`,
    '',
    'Merging resumes for this worker once the undone work is restored on the leader or its branch no longer contains it.',
  ].join('\n');
}

export function formatWorkerBaseRewrittenMessage(input: {
  workerName: string;
  workerBranch: string;
  leaderBranch: string;
  /** Newest former leader commit the worker branch still contains, if any. */
  staleBaseSha?: string;
}): string {
  const steps = [
    ...(input.staleBaseSha
      ? [`In the worker's worktree, run \`git rebase --onto ${input.leaderBranch} ${input.staleBaseSha} ${input.workerBranch}\`. It keeps only the commits made after the old leader commit. A plain \`git rebase\` can copy commits the leader dropped.`]
      : ['Remove commits the leader dropped on purpose from the worker branch, if it has any.']),
    `Check \`git log ${input.leaderBranch}..${input.workerBranch}\`: it must not list commits dropped from \`${input.leaderBranch}\` on purpose.`,
    `In the leader's worktree, run \`git merge ${input.workerBranch}\`. Automatic merging of ${input.workerName} resumes after that; until then the worker should not commit.`,
  ];
  return [
    `## Auto-merge held: ${input.workerName} is based on a commit the leader no longer has`,
    '',
    `\`${input.leaderBranch}\` was rewritten (rebase, amend or reset), so it no longer has some commits that the work of ${input.workerName} is based on.`,
    `Commits on \`${input.workerBranch}\` are not merged automatically, because that could bring back work the leader dropped.`,
    '',
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    '',
    `If \`${input.leaderBranch}\` lost those commits by mistake, bring the original commits back there instead (a merge, or a reset only if the branch has no newer commits; not a cherry-pick).`,
  ].join('\n');
}

export function formatWorkerLookalikeMessage(input: {
  workerName: string;
  workerBranch: string;
  leaderBranch: string;
  lookalike: Lookalike;
}): string {
  return [
    `## Auto-merge held: ${input.workerName} may carry work that was undone on the leader`,
    '',
    `Commit ${input.lookalike.workerCommit} on \`${input.workerBranch}\` makes the same edit as ${input.lookalike.undoneCommit}, which was merged and then undone on \`${input.leaderBranch}\`. The lines around it differ, so it can be a rebased copy or a separate change.`,
    '',
    `1. If it is an unwanted copy, remove that commit from \`${input.workerBranch}\`. Keep it if it is a separate change or the edit is wanted again.`,
    `2. Check \`git log ${input.leaderBranch}..${input.workerBranch}\`: it must not list other commits dropped from \`${input.leaderBranch}\` on purpose.`,
    `3. If ${input.workerName} is still not merged, run \`git merge ${input.workerBranch}\` in the leader's worktree. Automatic merging resumes after that.`,
  ].join('\n');
}
