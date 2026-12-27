/* global process, console */
/**
 * Owner probe for `omc tracker`: asks the real gh CLI the questions the tracker code depends on.
 *   node scripts/tracker-gh-probe.mjs [owner/name]
 * It needs gh logged in and reads only: issue and pull request lists, one label filter, one search query, the repository name.
 * It prints counts and field names, never tokens or issue bodies. Exit 0 when every check passes, 1 otherwise.
 */

import { execFileSync } from 'child_process';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const ISSUE_FIELDS = 'number,title,body,state,labels,url';
const PULL_FIELDS = 'number,title,body,url';

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });
}

const checks = [];

function check(name, run) {
  try {
    const detail = run();
    checks.push({ name, ok: true, detail });
  } catch (error) {
    const stderr = error && typeof error.stderr === 'string' ? error.stderr.trim() : '';
    checks.push({ name, ok: false, detail: stderr || String(error && error.message ? error.message : error) });
  }
}

let repo;
check('gh repo view', () => {
  const given = process.argv[2];
  const name = gh(['repo', 'view', ...(given ? [given] : []), '--json', 'nameWithOwner', '-q', '.nameWithOwner']).trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(name)) throw new Error(`not owner/name: ${name}`);
  repo = name;
  return name;
});

if (repo) {
  check('issue list with the json fields', () => {
    const items = JSON.parse(gh(['issue', 'list', '--repo', repo, '--state', 'all', '--limit', '3', '--json', ISSUE_FIELDS]));
    return `${items.length} issues; fields: ${Object.keys(items[0] ?? {}).join(',') || '(none to read)'}`;
  });
  check('issue list with --search', () => {
    const items = JSON.parse(gh(['issue', 'list', '--repo', repo, '--state', 'all', '--search', 'omc-tracker-probe', '--limit', '3', '--json', 'number']));
    return `${items.length} issues for a search`;
  });
  check('issue list with --label duplicate', () => {
    const items = JSON.parse(gh(['issue', 'list', '--repo', repo, '--state', 'all', '--label', 'duplicate', '--limit', '3', '--json', 'number']));
    return `${items.length} duplicate-labelled issues`;
  });
  check('pr list with the json fields', () => {
    const items = JSON.parse(gh(['pr', 'list', '--repo', repo, '--state', 'open', '--limit', '3', '--json', PULL_FIELDS]));
    return `${items.length} open pull requests`;
  });
  check('issue view as plain text', () => {
    const issues = JSON.parse(gh(['issue', 'list', '--repo', repo, '--state', 'all', '--limit', '1', '--json', 'number']));
    if (issues.length === 0) return 'no issue to view';
    const text = gh(['issue', 'view', String(issues[0].number), '--repo', repo]);
    return `${text.length} characters for #${issues[0].number}`;
  });
}

let failed = 0;
for (const result of checks) {
  if (!result.ok) failed += 1;
  console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.name}: ${result.detail}`);
}
process.exitCode = failed === 0 ? 0 : 1;
