import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getStateMutationLockFailureMessage, withStateFileMutationLock } from '../mode-state-io.js';

const linkFault = vi.hoisted(() => ({ code: null as string | null }));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    linkSync: (...args: Parameters<typeof actual.linkSync>) => {
      if (linkFault.code) {
        const error = new Error(`${linkFault.code}: link refused`) as NodeJS.ErrnoException;
        error.code = linkFault.code;
        throw error;
      }
      return actual.linkSync(...args);
    },
  };
});

describe('mutation lock on a filesystem without hard links', () => {
  let root: string;
  let filePath: string;
  let lockPath: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mso-link-'));
    mkdirSync(join(root, 'state'), { recursive: true });
    filePath = join(root, 'state', 'mode.json');
    lockPath = `${filePath}.mutation.lock`;
  });

  afterEach(() => {
    linkFault.code = null;
    rmSync(root, { recursive: true, force: true });
  });

  it.each(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL'])('publishes the owner by exclusive create when linkSync fails with %s', (code) => {
    linkFault.code = code;
    let inner: { acquired: boolean } | undefined;
    const outer = withStateFileMutationLock(filePath, () => {
      expect(JSON.parse(readFileSync(lockPath, 'utf8')).pid).toBe(process.pid);
      inner = withStateFileMutationLock(filePath, () => 'second');
    });
    expect(outer.acquired).toBe(true);
    expect(inner?.acquired).toBe(false);
    expect(existsSync(lockPath)).toBe(false);
  });

  it('treats a briefly empty fresh lock file as busy and leaves it in place', () => {
    linkFault.code = 'EPERM';
    writeFileSync(lockPath, '');
    expect(withStateFileMutationLock(filePath, () => 'x').acquired).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
  });

  it('refuses an old empty lock file, leaves it in place, and names its path', () => {
    linkFault.code = 'EPERM';
    writeFileSync(lockPath, '');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    expect(withStateFileMutationLock(filePath, () => 'x').acquired).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
    expect(getStateMutationLockFailureMessage()).toContain(lockPath);
    expect(getStateMutationLockFailureMessage()).toContain('Remove this file by hand');
  });
});
