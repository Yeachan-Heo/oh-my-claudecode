import { expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './merge-fixture.js';

export function writeHook(repoRoot: string, name: string, lines: string[]): string {
  const hooksDir = join(repoRoot, '.git', 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  const path = join(hooksDir, name);
  writeFileSync(path, ['#!/bin/sh', ...lines, ''].join('\n'), { mode: 0o755 });
  return path;
}

/** Fails only the nth `git worktree list --porcelain` call during action. */
export async function withFailingWorktreeList(repoRoot: string, occurrence: number, action: () => Promise<void>): Promise<void> {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();
  const shimDir = join(repoRoot, '..', 'failing-worktree-list');
  const countFile = join(shimDir, 'count');
  const failed = join(shimDir, 'failed');
  mkdirSync(shimDir);
  writeFileSync(join(shimDir, 'git'), [
    '#!/bin/sh',
    `case "$*" in worktree\\ list\\ --porcelain*)`,
    `  n=$(cat '${countFile}' 2>/dev/null || echo 0)`,
    '  n=$((n + 1))',
    `  printf '%s\\n' "$n" > '${countFile}'`,
    `  if [ "$n" = '${occurrence}' ]; then : > '${failed}'; echo 'simulated read failure' >&2; exit 128; fi`,
    '  ;;',
    'esac',
    `exec '${realGit}' "$@"`,
    '',
  ].join('\n'), { mode: 0o755 });
  const originalPath = process.env.PATH ?? '';
  vi.stubEnv('PATH', `${shimDir}:${originalPath}`);
  try {
    await action();
  } finally {
    vi.stubEnv('PATH', originalPath);
  }
  expect(existsSync(failed)).toBe(true);
}

type MergeContext = ReturnType<typeof useMergeFixture>;

export interface HooksPathHelpersEnv {
  readonly fixture: MergeContext['fixture'];
  readonly config: MergeContext['config'];
  readonly start: MergeContext['start'];
  readonly events: MergeContext['events'];
  readonly ancestryStatus: MergeContext['ancestryStatus'];
  readonly leaderPolicy: MergeContext['leaderPolicy'];
}

export function createHooksPathHelpers(env: HooksPathHelpersEnv) {
  async function refusesWorkerHookAt(hooksPath: string): Promise<void> {
    const { fixture, config, start, events, ancestryStatus, leaderPolicy } = env;
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    mkdirSync(join(repoRoot, 'tools'), { recursive: true });
    writeFileSync(join(repoRoot, 'tools', 'keep.txt'), 'keep\n');
    git(repoRoot, 'add', '--', 'tools/keep.txt');
    git(repoRoot, 'commit', '-m', 'add tools');
    mkdirSync(join(repoRoot, '.hooks'), { recursive: true });
    git(repoRoot, 'config', '--file', leaderPolicy(), 'core.hooksPath', hooksPath);
    const marker = join(repoRoot, '..', 'normalized-hook.log');
    const handle = await start();
    await handle.registerWorker(worker.name);
    mkdirSync(join(worker.worktreePath, '.hooks'), { recursive: true });
    writeFileSync(join(worker.worktreePath, '.hooks', 'pre-merge-commit'), [
      '#!/bin/sh',
      `echo ran >> ${JSON.stringify(marker)}`,
      'exit 1',
      '',
    ].join('\n'), { mode: 0o755 });
    git(worker.worktreePath, 'add', '--', '.hooks/pre-merge-commit');
    git(worker.worktreePath, 'commit', '-m', 'add pre-merge-commit hook');
    const sha = fixture.getBranchSha(worker.branch);

    await handle.pollOnce();

    expect(readFileSync(marker, 'utf8')).toBe('ran\n');
    expect(ancestryStatus(sha)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).not.toBe(sha);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  }

  return { refusesWorkerHookAt };
}

export function commitTrackedHooks(
  repoRoot: string,
  files: Record<string, { content: string; mode?: number }>,
): string {
  for (const [name, { content, mode }] of Object.entries(files)) {
    const path = join(repoRoot, name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content, mode === undefined ? undefined : { mode });
  }
  git(repoRoot, 'add', '--', ...Object.keys(files));
  git(repoRoot, 'commit', '-m', 'track hooks folder');
  return git(repoRoot, 'rev-parse', 'HEAD');
}

export function writeUntrackedHook(repoRoot: string, name: string, lines: string[], mode = 0o755): void {
  mkdirSync(join(repoRoot, '.githooks'), { recursive: true });
  writeFileSync(join(repoRoot, '.githooks', name), ['#!/bin/sh', ...lines, ''].join('\n'), { mode });
}
