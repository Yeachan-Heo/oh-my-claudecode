// Shared helpers for the reflog-off regression suites.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { leaderInboxPath } from '../../leader-inbox.js';

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
}

export function leaderSha(repoRoot: string, branch: string): string {
  return git(repoRoot, 'rev-parse', `refs/heads/${branch}`);
}

export function isAncestor(repoRoot: string, ancestor: string, descendant: string): boolean {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
      cwd: repoRoot, stdio: 'pipe',
    });
    return true;
  } catch {
    return false;
  }
}

export function writeRetiredRebaseState(input: {
  repoRoot: string;
  teamName: string;
  instanceId: string;
  leaderBranch: string;
  workerName: string;
  baseSha: string;
  originalSha: string;
  ontoSha: string;
  observed?: boolean;
}): void {
  const stateDir = join(input.repoRoot, '.omc', 'state', 'team', input.teamName);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'auto-merge-state.json'), JSON.stringify({
    lastShas: { [input.workerName]: input.originalSha },
    verified: {
      instanceId: input.instanceId,
      leaderBranch: input.leaderBranch,
      bases: {},
      retiredBases: {
        [input.workerName]: {
          baseSha: input.baseSha,
          originalSha: input.originalSha,
          ontoSha: input.ontoSha,
          kind: 'rebase',
          ...(input.observed ? { observed: true } : {}),
        },
      },
    },
  }));
}

export function persistedState(repoRoot: string, teamName: string): {
  verified?: { bases?: Record<string, string>; retiredBases?: Record<string, unknown> };
} {
  return JSON.parse(readFileSync(
    join(repoRoot, '.omc', 'state', 'team', teamName, 'auto-merge-state.json'), 'utf-8',
  )) as { verified?: { bases?: Record<string, string>; retiredBases?: Record<string, unknown> } };
}

export function leaderInbox(repoRoot: string, teamName: string): string {
  const path = leaderInboxPath(teamName, repoRoot);
  return existsSync(path) && statSync(path).isFile() ? readFileSync(path, 'utf-8') : '';
}

export function heldNoticeCount(inbox: string): number {
  return inbox.split('## Auto-merge held:').length - 1;
}

export function treeCommit(repoRoot: string, treeOf: string, parents: string[], message: string): string {
  return git(
    repoRoot, 'commit-tree', `${treeOf}^{tree}`, ...parents.flatMap((parent) => ['-p', parent]), '-m', message,
  );
}

export function commitWithFile(
  repoRoot: string,
  treeOf: string,
  parents: string[],
  file: { path: string; content: string },
  message: string,
): string {
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: repoRoot, encoding: 'utf-8', input: file.content,
  }).trim();
  const tree = execFileSync('git', ['mktree'], {
    cwd: repoRoot,
    encoding: 'utf-8',
    input: `${git(repoRoot, 'ls-tree', treeOf)}\n100644 blob ${blob}\t${file.path}\n`,
  }).trim();
  return git(repoRoot, 'commit-tree', tree, ...parents.flatMap((parent) => ['-p', parent]), '-m', message);
}
