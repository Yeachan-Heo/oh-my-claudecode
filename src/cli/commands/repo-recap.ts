/**
 * Repo Recap Command (`omc repo-recap collect`)
 *
 * Read-only facts for the repo-recap skill: open PRs with size and category,
 * open issues, recent releases and recently merged PRs, all read through gh.
 * The command never writes to the tracker and never renders Markdown; the
 * skill does both.
 */

import { Command } from 'commander';
import { collectRepoRecap, type RepoRecapData } from '../../features/repo-recap/collect.js';

export function formatRepoRecapSummary(data: RepoRecapData): string {
  const { prs, clusters } = data.pullRequests;
  const count = (category: string) => prs.filter((pr) => pr.category === category).length;
  // A list cut at its gh limit is shown with a plus sign: its count is a floor.
  const lines = [
    data.repo.nameWithOwner,
    `open PRs: ${prs.length}${data.truncated.openPullRequests ? '+' : ''} (own ${count('own')}, reviewable ${count('reviewable')}, problematic ${count('problematic')})`,
  ];
  if (clusters.length > 0) {
    lines.push(`clusters: ${clusters.map((c) => `${c.author} (${c.count})`).join(', ')}`);
  }
  lines.push(
    data.issuesDisabled
      ? 'open issues: issues are turned off for this repository'
      : `open issues: ${data.issues.length}${data.truncated.openIssues ? '+' : ''}`,
  );
  lines.push(`releases listed: ${data.releases.length}`);
  lines.push(`merged PRs listed: ${data.mergedPullRequests.length}`);
  lines.push(
    data.ownAuthors.note
      ? `own PRs from: ${data.ownAuthors.source} (${data.ownAuthors.note})`
      : `own PRs from: ${data.ownAuthors.source}`,
  );
  return lines.join('\n');
}

export function repoRecapCommand(): Command {
  const cmd = new Command('repo-recap');
  cmd.description('Read-only repository recap facts for the repo-recap skill (gh-backed)');

  cmd
    .command('collect')
    .description('Collect open PRs (sized and classified), open issues, releases and merged PRs')
    .option('--repo <owner/repo>', 'repository to read (defaults to the repository of the working directory)')
    .option('--json', 'print the full recap data as JSON', false)
    .action((options: { repo?: string; json?: boolean }) => {
      const result = collectRepoRecap({ cwd: process.cwd(), repo: options.repo });
      if (!result.ok) {
        console.error(result.reason);
        process.exitCode = 1;
        return;
      }
      console.log(options.json ? JSON.stringify(result.data, null, 2) : formatRepoRecapSummary(result.data));
    });

  return cmd;
}
