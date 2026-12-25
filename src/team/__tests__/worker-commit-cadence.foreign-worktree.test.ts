import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFallbackPoller } from '../worker-commit-cadence.js';

const GIT_ARGS = ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false'];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...GIT_ARGS, ...args], { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
}

async function waitFor(check: () => boolean, ms = 5000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A host repository with one commit; every other path the test creates lives under the returned root. */
function setupHost(): { root: string; host: string } {
  const root = mkdtempSync(join(tmpdir(), 'cadence-foreign-'));
  roots.push(root);
  const host = join(root, 'host');
  mkdirSync(host);
  git(host, 'init', '-q');
  writeFileSync(join(host, 'README.md'), 'host\n');
  git(host, 'add', 'README.md');
  git(host, 'commit', '-q', '-m', 'init');
  return { root, host };
}

/**
 * A worktree of host whose `.git` the worker replaced: a file naming a foreign repository, or a directory that is a
 * repository of its own. Either repository carries a core.fsmonitor hook that touches `marker`; git runs it on status and add.
 */
function replacedGitWorktree(root: string, host: string, kind: 'file' | 'dir', label: string): { wt: string; marker: string } {
  const wt = join(root, `wt-${label}`);
  const marker = join(root, `marker-${label}`);
  const hook = join(root, `fsmonitor-${label}.sh`);
  writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  git(host, 'worktree', 'add', '-q', '-b', `w-${label}`, wt);
  rmSync(join(wt, '.git'));
  if (kind === 'file') {
    const foreign = join(root, `foreign-${label}`);
    mkdirSync(foreign);
    git(foreign, 'init', '-q');
    writeFileSync(join(foreign, 'F.txt'), 'foreign\n');
    git(foreign, 'add', 'F.txt');
    git(foreign, 'commit', '-q', '-m', 'init');
    git(foreign, 'config', 'core.fsmonitor', hook);
    writeFileSync(join(wt, '.git'), `gitdir: ${join(foreign, '.git')}\n`);
  } else {
    git(wt, 'init', '-q');
    git(wt, 'add', 'README.md');
    git(wt, 'commit', '-q', '-m', 'init');
    git(wt, 'config', 'core.fsmonitor', hook);
  }
  return { wt, marker };
}

describe('startFallbackPoller refuses a worktree whose .git the worker replaced', () => {
  it.each(['file', 'dir'] as const)('control: plain git status in a worktree whose .git is a %s runs the foreign hook', (kind) => {
    const { root, host } = setupHost();
    const { wt, marker } = replacedGitWorktree(root, host, kind, `control-${kind}`);
    git(wt, 'status', '--porcelain');
    expect(existsSync(marker)).toBe(true);
  });

  it.each(['file', 'dir'] as const)('the poller commits nothing and runs no hook when .git is a %s', async (kind) => {
    const { root, host } = setupHost();
    const { wt, marker } = replacedGitWorktree(root, host, kind, `victim-${kind}`);
    const handle = startFallbackPoller(wt, 'worker-1', host, { intervalMs: 50 });
    try {
      writeFileSync(join(wt, 'edited.txt'), 'edited\n');
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(existsSync(marker)).toBe(false);
    } finally {
      handle.stop();
    }
  });

  it.each([
    ['the repository root', ''],
    ['a subdirectory of the repository', 'sub'],
  ])('commits a change in an ordinary worktree when repoRoot is %s', async (_label, sub) => {
    const { root, host } = setupHost();
    const wt = join(root, 'wt-plain');
    git(host, 'worktree', 'add', '-q', '-b', 'w-plain', wt);
    const repoRoot = join(host, sub);
    mkdirSync(repoRoot, { recursive: true });
    const handle = startFallbackPoller(wt, 'worker-1', repoRoot, { intervalMs: 50 });
    try {
      writeFileSync(join(wt, 'edited.txt'), 'edited\n');
      expect(await waitFor(() => git(wt, 'rev-list', '--count', 'HEAD') === '2')).toBe(true);
    } finally {
      handle.stop();
    }
  });

  it('commits nothing into the host when the worktree has no .git', async () => {
    const { host } = setupHost();
    const wt = join(host, 'wt-missing');
    git(host, 'worktree', 'add', '-q', '-b', 'w-missing', wt);
    rmSync(join(wt, '.git'));
    writeFileSync(join(host, 'wip.txt'), 'leader work\n');
    const before = git(host, 'rev-parse', 'HEAD');
    const handle = startFallbackPoller(wt, 'worker-1', host, { intervalMs: 50 });
    try {
      writeFileSync(join(wt, 'edited.txt'), 'edited\n');
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(git(host, 'rev-parse', 'HEAD')).toBe(before);
    } finally {
      handle.stop();
    }
  });

  it('neither adds nor runs the core.fsmonitor of a nested repository of the worker', async () => {
    const { root, host } = setupHost();
    const wt = join(root, 'wt-nested');
    const marker = join(root, 'marker-nested');
    const hook = join(root, 'fsmonitor-nested.sh');
    writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    git(host, 'worktree', 'add', '-q', '-b', 'w-nested', wt);
    const sub = join(wt, 'sub');
    mkdirSync(sub);
    git(sub, 'init', '-q');
    writeFileSync(join(sub, 'S.txt'), 's\n');
    git(sub, 'add', 'S.txt');
    git(sub, 'commit', '-q', '-m', 'init');
    git(sub, 'config', 'core.fsmonitor', hook);
    const handle = startFallbackPoller(wt, 'worker-1', host, { intervalMs: 50 });
    try {
      writeFileSync(join(sub, 'S.txt'), 'changed\n');
      writeFileSync(join(wt, 'edited.txt'), 'edited\n');
      expect(await waitFor(() => git(wt, 'rev-list', '--count', 'HEAD') === '2')).toBe(true);
      expect(git(wt, 'ls-tree', 'HEAD', 'sub')).toBe('');
      expect(existsSync(marker)).toBe(false);
    } finally {
      handle.stop();
    }
  });
});
