// The identity of the leader's reflog file must tell a file that Git replaced from the one that was seen before.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({ stat: undefined as undefined | (() => unknown) }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    statSync: ((...args: Parameters<typeof actual.statSync>) => (
      fault.stat && String(args[0]).includes('logs') ? fault.stat() : actual.statSync(...args)
    )) as typeof actual.statSync,
  };
});

import { isSameReflogFile, leaderReflogFileId } from '../leader-reflog-file.js';

describe('identity of the leader reflog file', () => {
  let repo: string;
  const git = (...args: string[]): string => execFileSync(
    'git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, encoding: 'utf-8', stdio: 'pipe' },
  ).trim();
  const id = (): string => leaderReflogFileId(repo, 'lead');
  const stat = (ino: bigint, birthtimeNs: bigint, ctimeNs: bigint): string => {
    fault.stat = () => ({ ino, birthtimeNs, ctimeNs });
    return id()!;
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'omc-reflog-file-'));
    git('init', '-q', '-b', 'lead');
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'first');
  });
  afterEach(() => {
    fault.stat = undefined;
    rmSync(repo, { recursive: true, force: true });
  });

  it('does not take a new file with a reused inode for the file that was seen right after its creation', () => {
    const saved = stat(7n, 100n, 100n);
    expect(isSameReflogFile(saved, stat(7n, 100n, 250n))).toBe(true);
    expect(isSameReflogFile(saved, stat(7n, 200n, 200n))).toBe(false);
    expect(isSameReflogFile(saved, stat(7n, 200n, 250n))).toBe(false);
  });

  it('proves nothing where the file system has no creation times', () => {
    expect(isSameReflogFile(stat(7n, 0n, 100n), stat(7n, 0n, 100n))).toBe(false);
  });

  it('proves nothing after a failed read, also when the next read works', () => {
    const healthy = id();
    fault.stat = () => { throw Object.assign(new Error('EIO: simulated'), { code: 'EIO' }); };
    const failed = id();
    expect(failed).toBeDefined();
    expect(isSameReflogFile(failed!, failed)).toBe(false);
    expect(isSameReflogFile(failed!, healthy)).toBe(false);
    expect(isSameReflogFile(healthy!, failed)).toBe(false);
  });

  it('gives no identity to a branch without a reflog file', () => {
    const none = leaderReflogFileId(repo, 'other');
    expect(isSameReflogFile(none, leaderReflogFileId(repo, 'other'))).toBe(true);
    expect(isSameReflogFile(none, id())).toBe(false);
  });
});
