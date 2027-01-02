import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';
import { atomicWriteJson } from '../fs-utils.js';

describe('auto-merge fan-out recovery', () => {
  const context = useMergeFixture();
  const { start, ancestryStatus } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;
  let persistedPath: string;

  beforeEach(() => {
    ({ fixture, config } = context);
    persistedPath = join(config.repoRoot, '.omc', 'state', 'team', config.teamName, 'auto-merge-state.json');
  });

  it.skipIf(process.platform === 'win32')('keeps a pending receiver base across a transient Git read failure', async () => {
    const { repoRoot, leaderBranch } = config;
    const [sender, receiver] = fixture.workers;
    git(repoRoot, 'checkout', '--detach');
    const base = fixture.getBranchSha(leaderBranch);
    await fixture.commitFile(receiver.name, 'receiver.txt', 'receiver work\n');
    const receiverSha = fixture.getBranchSha(receiver.branch);
    const senderSha = await fixture.commitFile(sender.name, 'sender.txt', 'sender work\n');
    const tree = git(repoRoot, 'merge-tree', '--write-tree', base, senderSha).split('\n')[0];
    const candidate = execFileSync('git', ['commit-tree', tree, '-p', base, '-p', senderSha, '-m', 'merge sender'], {
      cwd: repoRoot, encoding: 'utf-8', stdio: 'pipe',
    }).trim();
    git(repoRoot, 'update-ref', `refs/heads/${leaderBranch}`, candidate, base);
    const senderSha2 = await fixture.commitFile(sender.name, 'sender2.txt', 'sender work 2\n');
    writeFileSync(join(receiver.worktreePath, '.hook-paused'), '');
    atomicWriteJson(persistedPath, {
      lastShas: { [receiver.name]: receiverSha, [sender.name]: senderSha2 },
      pendingFanOut: {
        instanceId: config.instanceId,
        leaderBranch,
        workers: {
          [sender.name]: {
            workerSha: senderSha,
            leaderSha: base,
            candidate,
            receiverBases: { [receiver.name]: base },
            checkoutRequired: false,
          },
        },
      },
    });

    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).stdout.trim();
    const shimDir = join(repoRoot, '..', 'transient-git-shim');
    mkdirSync(shimDir);
    writeFileSync(join(shimDir, 'git'), [
      '#!/bin/sh',
      `real_git=${JSON.stringify(realGit)}`,
      'if [ "$1" = "merge-base" ] && [ "$2" = "--is-ancestor" ] && [ "$3" = "--" ] && [ "$5" = ' + JSON.stringify(receiverSha) + ' ]; then',
      '  echo "simulated transient git read failure" >&2',
      '  exit 128',
      'fi',
      'exec "$real_git" "$@"',
      '',
    ].join('\n'), { mode: 0o755 });

    const restarted = await start();
    await restarted.registerWorker(sender.name, base);
    await restarted.registerWorker(receiver.name);
    const originalPath = process.env.PATH;
    vi.stubEnv('PATH', `${shimDir}:${originalPath ?? ''}`);
    await restarted.pollOnce();
    vi.stubEnv('PATH', originalPath ?? '');

    const afterFailure = JSON.parse(readFileSync(persistedPath, 'utf-8')) as {
      pendingFanOut?: { workers?: Record<string, { receiverBases?: Record<string, string> }> };
    };
    expect(afterFailure.pendingFanOut?.workers?.[sender.name]?.receiverBases?.[receiver.name]).toBe(base);

    rmSync(join(receiver.worktreePath, '.hook-paused'), { force: true });
    await restarted.pollOnce();
    await restarted.pollOnce();

    expect(ancestryStatus(senderSha2)).toBe(0);
    expect(ancestryStatus(senderSha, receiver.branch)).toBe(0);
    expect(ancestryStatus(senderSha2, receiver.branch)).toBe(0);
  });
});
