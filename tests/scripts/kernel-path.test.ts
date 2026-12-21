/**
 * Kernel path walker shared by the plan write guard and the session guard (scripts/lib/kernel-path.mjs).
 * The walker follows each link where it stands, the way the kernel does, and leaves a missing part as text.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

  it('applies ".." to a missing part that it removes again', () => {
    expect(walkKernelPath('missing/../x', join(base, 'p'))).toBe(join(base, 'p', 'x'));
  });

  it('applies two ".." after a missing part: one removes the part, the other goes to the parent', () => {
    expect(walkKernelPath('missing/../../x', join(base, 'p'))).toBe(join(base, 'x'));
  });

  it('returns null for a link loop', () => {
    symlinkSync(join(base, 'p', 'b'), join(base, 'p', 'a'));
    symlinkSync(join(base, 'p', 'a'), join(base, 'p', 'b'));
    expect(walkKernelPath('a/x', join(base, 'p'))).toBeNull();
  });

  it('returns null for a regular file used as a directory', () => {
    writeFileSync(join(base, 'p', 'file.txt'), 'x');
    expect(walkKernelPath('file.txt/x', join(base, 'p'))).toBeNull();
  });

  it('follows a link in an absolute path', () => {
    symlinkSync(outside, join(base, 'p', 'link'));
    expect(walkKernelPath(join(base, 'p', 'link', 'x'), join(base, 'p'))).toBe(join(outside, 'x'));
  });

  it('follows the last component when followLast is true', () => {
    symlinkSync(outside, join(base, 'p', 'link'));
    expect(walkKernelPath('link', join(base, 'p'), true)).toBe(outside);
  });

  it('does not follow a link in the middle when followLast is false, and follows it in the directory part', () => {
    symlinkSync(outside, join(base, 'p', 'link'));
    expect(walkKernelPath('link/x', join(base, 'p'), false)).toBe(join(outside, 'x'));
  });
});
