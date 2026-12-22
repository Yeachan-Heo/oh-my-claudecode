import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { getModifiedFiles } from '../index.js';

const tempDirs: string[] = [];

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('getModifiedFiles on real git output', () => {
  it('lists a modified non-ASCII file unquoted and leaves out a deleted file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-code-simplifier-'));
    tempDirs.push(dir);
    git(dir, ['init', '-q']);
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'café.ts'), 'export const a = 1;\n');
    writeFileSync(join(dir, 'src', 'gone.ts'), 'export const b = 2;\n');
    git(dir, ['add', '.']);
    git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);

    writeFileSync(join(dir, 'src', 'café.ts'), 'export const a = 3;\n');
    git(dir, ['rm', '-q', 'src/gone.ts']);

    expect(getModifiedFiles(dir)).toEqual(['src/café.ts']);
  });
});
