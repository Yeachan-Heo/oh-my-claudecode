/* global console, process */
/**
 * Owner probe for `omc instructions`. Read-only: lists the PRs of the instruction branch and reads their
 * comments, then checks that the real gh output has the shape the instruction code parses. It writes
 * nothing and comments nothing, and needs gh logged in to the repository in the working directory.
 *
 *   node scripts/probe-instructions-gh.mjs
 *
 * Exit 0 when every shape matches, 1 otherwise.
 */

import { execFileSync } from 'node:child_process';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const BRANCH = 'omc/instructions';

function gh(args) {
  return JSON.parse(
    execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 }),
  );
}

function expectNumbers(list, label) {
  if (!Array.isArray(list)) throw new Error(`${label}: not a JSON array`);
  for (const item of list) {
    if (!Number.isInteger(item?.number)) throw new Error(`${label}: item without an integer number`);
    if (typeof item.isCrossRepository !== 'boolean') throw new Error(`${label}: item without isCrossRepository`);
    if (typeof item.headRefOid !== 'string') throw new Error(`${label}: item without headRefOid`);
  }
  return list.filter((item) => !item.isCrossRepository).map((item) => item.number);
}

function expectComments(view, number) {
  if (!Array.isArray(view?.comments)) throw new Error(`pr ${number}: comments is not an array`);
  for (const comment of view.comments) {
    if (typeof comment?.body !== 'string') throw new Error(`pr ${number}: comment without a body string`);
    if (comment.author !== null && comment.author !== undefined && typeof comment.author.login !== 'string') {
      throw new Error(`pr ${number}: author without a login string`);
    }
  }
  return view.comments.length;
}

try {
  const fields = 'number,isCrossRepository,headRefOid';
  const open = expectNumbers(gh(['pr', 'list', '--head', BRANCH, '--state', 'open', '--json', fields]), 'open PRs');
  const closed = expectNumbers(gh(['pr', 'list', '--head', BRANCH, '--state', 'closed', '--json', fields]), 'closed PRs');
  let comments = 0;
  for (const number of [...open, ...closed].slice(0, 10)) {
    comments += expectComments(gh(['pr', 'view', String(number), '--json', 'comments']), number);
  }
  console.log(JSON.stringify({ branch: BRANCH, openPrs: open.length, closedPrs: closed.length, commentsRead: comments, shapes: 'ok' }));
} catch (error) {
  console.error(`probe failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
