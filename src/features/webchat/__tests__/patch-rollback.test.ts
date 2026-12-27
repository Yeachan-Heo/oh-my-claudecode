import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyWebchatBlocks, parseWebchatBlocks } from '../patch.js';

// The second write fails, and so does the restore of the first file: the answer then reports the files that stay half-written.
const failRestore = vi.hoisted(() => ({ on: false }));

vi.mock('../../../lib/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/atomic-write.js')>();
  return {
    ...actual,
    atomicReplaceUserFileSync: (filePath: string, ...rest: unknown[]) => {
      if (filePath.endsWith('b.txt')) throw new Error('disk full');
      return (actual.atomicReplaceUserFileSync as (...args: unknown[]) => unknown)(filePath, ...rest);
    },
    atomicWriteFileSync: (filePath: string, ...rest: unknown[]) => {
      if (failRestore.on && filePath.endsWith('a.txt')) throw new Error('restore denied');
      return (actual.atomicWriteFileSync as (...args: unknown[]) => unknown)(filePath, ...rest);
    },
  };
});

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'webchat-rollback-'));
  failRestore.on = false;
});

afterEach(() => {
  failRestore.on = false;
  rmSync(root, { recursive: true, force: true });
});

describe('applyWebchatBlocks when a write fails', () => {
  it('says which files stay half-written when a restore fails too', () => {
    writeFileSync(join(root, 'a.txt'), 'one\n');
    writeFileSync(join(root, 'b.txt'), 'two\n');
    const blocks = [
      ...parseWebchatBlocks('a.txt\n<<<<<<< SEARCH\none\n=======\nONE\n>>>>>>> REPLACE\n'),
      ...parseWebchatBlocks('b.txt\n<<<<<<< SEARCH\ntwo\n=======\nTWO\n>>>>>>> REPLACE\n'),
    ];
    failRestore.on = true;

    expect(() => applyWebchatBlocks(root, blocks, { dryRun: false })).toThrow(/partly applied.*a\.txt/);
    expect(readFileSync(join(root, 'b.txt'), 'utf-8')).toBe('two\n');
  });
});
