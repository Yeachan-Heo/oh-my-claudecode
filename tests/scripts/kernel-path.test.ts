/**
 * Kernel path walker shared by the plan write guard and the session guard (scripts/lib/kernel-path.mjs).
 * The walker follows each link where it stands, the way the kernel does, and leaves a missing part as text.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { walkKernelPath } from '../../scripts/lib/kernel-path.mjs';

let root = '';
let base = '';
let outside = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kernel-path-'));
  base = realpathSync(root);
  outside = join(base, 'outside');
  mkdirSync(outside);
  mkdirSync(join(base, 'p'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('walkKernelPath', () => {
  it('follows a link to a directory outside the base', () => {
    symlinkSync(outside, join(base, 'p', 'link'));
    expect(walkKernelPath('link/x', join(base, 'p'))).toBe(join(outside, 'x'));
  });

  it('applies ".." after a link to the parent of the link target', () => {
    mkdirSync(join(base, 'deep', 'target'), { recursive: true });
    symlinkSync(join(base, 'deep', 'target'), join(base, 'p', 'link'));
    expect(walkKernelPath('link/../y', join(base, 'p'))).toBe(join(base, 'deep', 'y'));
  });

  it('keeps a missing tail as text and resolves the existing part', () => {
    expect(walkKernelPath('new/dir/file.txt', join(base, 'p'))).toBe(join(base, 'p', 'new', 'dir', 'file.txt'));
  });

  it('does not follow the last component when followLast is false', () => {
    symlinkSync(outside, join(base, 'p', 'link'));
    expect(walkKernelPath('link', join(base, 'p'), false)).toBe(join(base, 'p', 'link'));
  });

  it('returns null for a dangling link', () => {
    symlinkSync(join(base, 'missing'), join(base, 'p', 'dangling'));
    expect(walkKernelPath('dangling/x', join(base, 'p'))).toBeNull();
  });
});
