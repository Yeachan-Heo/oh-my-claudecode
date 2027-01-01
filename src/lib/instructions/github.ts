/**
 * gh calls for the instruction PR. Arguments go through an array (no shell); answers are JSON.
 */

import { spawnSync } from 'child_process';
import { InstructionsError } from './file.js';
import { INSTRUCTIONS_BRANCH } from './git.js';

export interface PrComment {
  /** Login of the author, or an empty string when GitHub has none. */
  author: string;
  body: string;
}

function runGh(root: string, args: readonly string[]): string {
  const result = spawnSync('gh', [...args], {
    cwd: root,
    encoding: 'utf8',
    env: process.env,
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) {
    throw new InstructionsError(1, 'gh is required (GitHub CLI, logged in); it could not run');
  }
  if (result.status !== 0) {
    throw new InstructionsError(1, `gh ${args.slice(0, 2).join(' ')} failed: ${result.stderr.trim().slice(0, 400)}`);
  }
  return result.stdout;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new InstructionsError(1, 'gh returned output that is not JSON');
  }
}

export interface InstructionPr {
  number: number;
  /** The sha of the PR's head commit when the PR was last looked at. */
  headRefOid: string;
}

/**
 * The instruction branch's PRs in `state`, from this repository only. `--head` matches the branch name in every fork
 * too, so a fork PR with the same branch name is left out.
 */
export function listPrs(root: string, state: 'open' | 'closed'): InstructionPr[] {
  const parsed = parseJson(
    runGh(root, ['pr', 'list', '--head', INSTRUCTIONS_BRANCH, '--state', state, '--limit', '1000', '--json', 'number,isCrossRepository,headRefOid']),
  );
  if (!Array.isArray(parsed)) throw new InstructionsError(1, 'gh pr list returned an unexpected shape');
  return parsed.flatMap((item: { number?: unknown; isCrossRepository?: unknown; headRefOid?: unknown }) => {
    if (
      typeof item.number !== 'number' ||
      !Number.isInteger(item.number) ||
      typeof item.isCrossRepository !== 'boolean' ||
      typeof item.headRefOid !== 'string'
    ) {
      throw new InstructionsError(1, 'gh pr list returned an unexpected shape');
    }
    return item.isCrossRepository ? [] : [{ number: item.number, headRefOid: item.headRefOid }];
  });
}

export function listPrComments(root: string, number: number): PrComment[] {
  const parsed = parseJson(runGh(root, ['pr', 'view', String(number), '--json', 'comments'])) as {
    comments?: Array<{ author?: { login?: string } | null; body?: string }>;
  };
  return (parsed.comments ?? []).map((comment) => ({
    author: comment.author?.login ?? '',
    body: comment.body ?? '',
  }));
}

export function commentOnPr(root: string, number: number, body: string): void {
  runGh(root, ['pr', 'comment', String(number), '--body', body]);
}

export function createPr(root: string, base: string, title: string, body: string): void {
  runGh(root, ['pr', 'create', '--base', base, '--head', INSTRUCTIONS_BRANCH, '--title', title, '--body', body]);
}

export function editPrBody(root: string, number: number, body: string): void {
  runGh(root, ['pr', 'edit', String(number), '--body', body]);
}
