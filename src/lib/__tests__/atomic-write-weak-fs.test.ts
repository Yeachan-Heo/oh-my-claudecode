import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

// Filesystem double: DrvFs, exFAT and some shares accept a 0600 request but keep
// the mode they report, and their chmod either fails with a code or does nothing.
const fsDouble = vi.hoisted(() => ({
  widenNewFiles: false,
  fchmodError: null as string | null,
  fchmodNoop: false,
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    openSync: ((path: string, flags: string, mode?: number) => {
      const fd = actual.openSync(path, flags, mode);
      if (fsDouble.widenNewFiles && flags === 'wx') actual.fchmodSync(fd, 0o644);
      return fd;
    }) as typeof actual.openSync,
    fchmodSync: ((fd: number, mode: number) => {
      if (fsDouble.fchmodError) {
        throw Object.assign(new Error(`chmod refused: ${fsDouble.fchmodError}`), { code: fsDouble.fchmodError });
      }
      if (fsDouble.fchmodNoop) return;
      return actual.fchmodSync(fd, mode);
    }) as typeof actual.fchmodSync,
  };
});

import { atomicWriteFileSync } from '../atomic-write.js';

describe('atomicWriteFileSync on a filesystem that ignores Unix modes', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'atomic-weak-fs-'));
    fsDouble.widenNewFiles = true;
    fsDouble.fchmodError = null;
    fsDouble.fchmodNoop = false;
  });

  afterEach(() => {
    fsDouble.widenNewFiles = false;
    fsDouble.fchmodError = null;
    fsDouble.fchmodNoop = false;
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL'])(
    'writes when chmod fails with %s and the new file keeps a wider mode',
    (code) => {
      fsDouble.fchmodError = code;
      const target = join(dir, 'state.json');
      atomicWriteFileSync(target, '{"active":true}');
      expect(readFileSync(target, 'utf8')).toBe('{"active":true}');
    },
  );

  it('writes when chmod succeeds without changing the mode', () => {
    fsDouble.fchmodNoop = true;
    const target = join(dir, 'state.json');
    atomicWriteFileSync(target, 'payload');
    expect(readFileSync(target, 'utf8')).toBe('payload');
  });

  it('keeps refusing when chmod fails with a code that is not a capability refusal', () => {
    fsDouble.fchmodError = 'EACCES';
    expect(() => atomicWriteFileSync(join(dir, 'state.json'), 'payload')).toThrow(/EACCES/);
  });
});
