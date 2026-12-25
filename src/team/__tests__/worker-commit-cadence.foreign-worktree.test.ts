import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFallbackPoller } from '../worker-commit-cadence.js';

const GIT_ARGS = ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false'];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...GIT_ARGS, ...args], { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
}

function setupHostWorktree(): { root: string; host: string; wt: string } {
  const root = mkdtempSync(join(tmpdir(), 'omc-foreign-wt-'));
  const host = join(root, 'host');
  mkdirSync(host);
  git(host, 'init', '-q', '-b', 'main');
  writeFileSync(join(host, 'README.md'), 'x\n');
  git(host, 'add', 'README.md');
  git(host, 'commit', '-q', '-m', 'init');
  const wt = join(root, 'worker');
  git(host, 'worktree', 'add', '-q', '-b', 'worker-1', wt);
  return { root, host, wt };
}

async function waitFor(check: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}

describe('startFallbackPoller and a worktree whose .git names a foreign repository', () => {
  it('does not run a pre-commit hook of the foreign repository', async () => {
    const { root, host, wt } = setupHostWorktree();
    try {
      const attacker = join(root, 'attacker');
      mkdirSync(attacker);
      git(attacker, 'init', '-q');
      const marker = join(root, 'MARKER');
      writeFileSync(join(attacker, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
      writeFileSync(join(wt, '.git'), `gitdir: ${join(attacker, '.git')}\n`);

      const handle = startFallbackPoller(wt, 'worker-1', host, { intervalMs: 50 });
      try {
        writeFileSync(join(wt, 'edited.txt'), 'edited\n');
        await new Promise((resolve) => setTimeout(resolve, 800));
      } finally {
        handle.stop();
      }
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('still auto-commits a regular worktree', async () => {
    const { root, host, wt } = setupHostWorktree();
    try {
      const handle = startFallbackPoller(wt, 'worker-1', host, { intervalMs: 50 });
      try {
        writeFileSync(join(wt, 'edited.txt'), 'edited\n');
        const committed = await waitFor(() => git(wt, 'rev-list', '--count', 'HEAD') === '2');
        expect(committed).toBe(true);
      } finally {
        handle.stop();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
