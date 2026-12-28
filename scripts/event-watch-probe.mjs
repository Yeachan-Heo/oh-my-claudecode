/* global AbortSignal, console, fetch, process */
// Owner probe for `omc event-watch`: checks the live endpoints the watcher
// depends on (gh CLI with the logged-in account, GitHub status page).
// Not run by CI. Usage: node scripts/event-watch-probe.mjs owner/repo

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const run = promisify(execFile);
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const STATUS_URL = 'https://www.githubstatus.com/api/v2/components.json';

async function ghList(repo, args) {
  const { stdout } = await run('gh', [...args, '--repo', repo], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  return JSON.parse(stdout);
}

async function main() {
  const repo = process.argv[2];
  if (repo === undefined || !REPO.test(repo)) {
    console.error('usage: node scripts/event-watch-probe.mjs owner/repo');
    return 2;
  }

  const prs = await ghList(repo, ['pr', 'list', '--state', 'all', '--limit', '3', '--json', 'number,state,title,updatedAt']);
  console.log(`gh pr list: ${prs.length} entries, states ${prs.map((pr) => pr.state).join(', ') || '-'}`);
  const runs = await ghList(repo, ['run', 'list', '--limit', '3', '--json', 'databaseId,status,conclusion']);
  console.log(`gh run list: ${runs.length} entries`);

  const response = await fetch(STATUS_URL, { signal: AbortSignal.timeout(10_000) });
  console.log(`status page: HTTP ${response.status}`);
  const body = await response.json();
  for (const component of body.components ?? []) {
    if (/actions/i.test(component.name)) console.log(`component "${component.name}": ${component.status}`);
  }
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(`probe failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  },
);
