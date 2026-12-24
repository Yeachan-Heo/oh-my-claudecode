import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { safeRealpath } from '../safe-realpath.js';

describe('safeRealpath', () => {
  let base: string;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'safe-realpath-')));
    mkdirSync(join(base, 'dir'));
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  it('resolves an existing file to its real path', () => {
    expect(safeRealpath(join(base, 'dir'))).toBe(join(base, 'dir'));
  });

  it('resolves a missing nested path through its nearest existing ancestor', () => {
    expect(safeRealpath(join(base, 'dir', 'a', 'b.ts'), { strict: true })).toBe(
      join(base, 'dir', 'a', 'b.ts'),
    );
    expect(safeRealpath(join(base, 'dir', 'a', 'b.ts'))).toBe(join(base, 'dir', 'a', 'b.ts'));
  });

  it('strict: throws for a dangling symlink instead of returning the lexical path', () => {
    symlinkSync(join(base, 'missing.ts'), join(base, 'dir', 'dead.ts'));
    expect(() => safeRealpath(join(base, 'dir', 'dead.ts'), { strict: true })).toThrow();
  });

  it('strict: throws when an ancestor is a dangling symlink', () => {
    symlinkSync(join(base, 'missing'), join(base, 'dir', 'dead'));
    expect(() => safeRealpath(join(base, 'dir', 'dead', 'x.ts'), { strict: true })).toThrow();
  });

  it('default: returns the lexical path for a dangling symlink (team callers)', () => {
    symlinkSync(join(base, 'missing.ts'), join(base, 'dir', 'dead.ts'));
    expect(safeRealpath(join(base, 'dir', 'dead.ts'))).toBe(resolve(join(base, 'dir', 'dead.ts')));
  });
});
