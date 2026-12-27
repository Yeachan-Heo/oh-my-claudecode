import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const link = vi.hoisted(() => ({ before: undefined as (() => void) | undefined }));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    linkSync: (from: string, to: string) => {
      const before = link.before;
      link.before = undefined;
      before?.();
      actual.linkSync(from, to);
    },
  };
});

import { captureActiveGitLocks } from '../drain-platform.js';

let root: string | undefined;
afterEach(() => {
  link.before = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

it.skipIf(process.platform !== 'linux')('keeps a foreign lock taken after the prepared hook ended during a scan', async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-drain-phase-')));
  const repo = join(root, 'repo');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'base');
  git('branch', 'a');
  git('branch', 'b');
  const common = join(repo, '.git');
  const gitDir = join(root, 'gitdir');
  const scratch = join(gitDir, 'omc-drain-PHASE');
  mkdirSync(scratch, { recursive: true });
  writeFileSync(join(gitDir, 'commondir'), '../repo/.git\n');
  const hooks = join(root, 'hooks');
  mkdirSync(hooks);
  const ready = join(hooks, 'ready');
  writeFileSync(join(hooks, 'reference-transaction'),
    `#!/bin/sh\nif [ "$1" = prepared ]; then echo $$ > "${ready}.tmp"; mv "${ready}.tmp" "${ready}"; sleep 60 >/dev/null 2>&1; fi\n`, { mode: 0o755 });
  const input = join(root, 'input');
  writeFileSync(input, 'delete refs/heads/a\ndelete refs/heads/b\n');
  const fd = openSync(input, 'r');
  const child = spawn('git', ['-c', `core.hooksPath=${hooks}`, 'update-ref', '--stdin'], {
    cwd: repo, detached: true, stdio: [fd, 'ignore', 'ignore'],
  });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  const lock = join(common, 'refs/heads/b.lock');
  let raced = false;
  try {
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 5000, interval: 10 });
    expect(existsSync(lock)).toBe(true);
    link.before = () => {
      // The hook ends, Git releases its locks, and another writer takes b.
      process.kill(Number(readFileSync(ready, 'utf8')), 'SIGKILL');
      const until = Date.now() + 5000;
      while (existsSync(lock) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      if (existsSync(lock)) return;
      writeFileSync(lock, '');
      raced = true;
    };
    const budget = { pins: 0, exhausted: false };
    captureActiveGitLocks(scratch, 'refs/heads/main', Date.now() + 10000, budget, child.pid);
    expect(raced).toBe(true);
    expect(budget.pins).toBe(0);
    expect(existsSync(join(scratch, 'refs/heads/b.lock'))).toBe(false);
    expect(existsSync(lock)).toBe(true);
  } finally {
    try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* The group already exited. */ }
    await closed;
    closeSync(fd);
  }
}, 20000);
