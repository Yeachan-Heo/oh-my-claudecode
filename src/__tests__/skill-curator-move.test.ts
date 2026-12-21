/**
 * Skill curator cross-device move fallback: force EXDEV and verify copy/unlink success and copy-failure safety.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  rename: null as null | (() => never),
  copy: null as null | (() => never),
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (hooks.rename) return hooks.rename();
      return actual.renameSync(...args);
    },
    copyFileSync: (...args: Parameters<typeof actual.copyFileSync>) => {
      if (hooks.copy) return hooks.copy();
      return actual.copyFileSync(...args);
    },
  };
});

import { moveFile } from '../hooks/learner/curator.js';

function crossDeviceError(): never {
  throw Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' });
}

describe('skill curator cross-device move fallback', () => {
  let tmp = '';

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'skill-curator-move-'));
    hooks.rename = null;
    hooks.copy = null;
  });

  afterEach(() => {
    hooks.rename = null;
    hooks.copy = null;
    rmSync(tmp, { recursive: true, force: true });
  });

  it('copies the bytes and removes the source when rename fails with EXDEV', () => {
    const from = join(tmp, 'from.md');
    const to = join(tmp, 'to.md');
    writeFileSync(from, 'original bytes');
    hooks.rename = crossDeviceError;

    moveFile(from, to);

    expect(readFileSync(to, 'utf8')).toBe('original bytes');
    expect(existsSync(from)).toBe(false);
  });

  it('keeps the source bytes when the cross-device copy fails', () => {
    const from = join(tmp, 'from.md');
    const to = join(tmp, 'to.md');
    writeFileSync(from, 'original bytes');
    hooks.rename = crossDeviceError;
    hooks.copy = () => {
      throw new Error('disk full');
    };

    expect(() => moveFile(from, to)).toThrow(/disk full/);

    expect(readFileSync(from, 'utf8')).toBe('original bytes');
    expect(existsSync(to)).toBe(false);
  });
});
