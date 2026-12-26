/* global process */
// A repository that plants a link at the skeleton file name must not let the skeleton write reach a file outside the state root.
// The first call names the file; the control shows that a project without a .omc folder gets its skeleton in the state folder.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeReadSkeleton } from '../../scripts/lib/code-skeleton.mjs';

let base;
let savedHome;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'code-skeleton-'));
  savedHome = process.env.HOME;
  process.env.HOME = base;
});

afterAll(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
});

// A module of `functions` exported functions, each with a body of `bodyLines` lines: well over the five-line cut.
function tsSource(functions, bodyLines) {
  const out = ['// fixture module', "import { helper } from './helper';", ''];
  for (let f = 1; f <= functions; f++) {
    out.push(`export function fn${f}(a: number): number {`);
    for (let i = 0; i < bodyLines; i++) out.push(`  const v${i} = helper(a + ${i});`);
    out.push('  return a;', '}', '');
  }
  return `${out.join('\n')}\n`;
}

describe('writeReadSkeleton with a link planted at the skeleton name', () => {
  it('control: a project without a .omc folder gets its skeleton under the state folder', () => {
    const repo = join(base, 'repo-control');
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src', 'a.ts'), tsSource(40, 72));
    const stateRoot = join(repo, '.omc');
    expect(existsSync(stateRoot)).toBe(false);
    const first = writeReadSkeleton(join(repo, 'src', 'a.ts'), stateRoot, 'src/a.ts');
    expect(dirname(first)).toBe(join(stateRoot, 'state', 'skeleton'));
    expect(first.endsWith('.ts')).toBe(true);
    expect(readFileSync(first, 'utf8').length).toBeGreaterThan(0);
  });

  it.skipIf(process.platform === 'win32')('a skeleton write does not follow a link at the skeleton name out of the state root', () => {
    const repo = join(base, 'repo');
    mkdirSync(join(repo, 'src'), { recursive: true });
    const source = join(repo, 'src', 'a.ts');
    writeFileSync(source, tsSource(40, 72));
    const stateRoot = join(repo, '.omc');

    const first = writeReadSkeleton(source, stateRoot, 'src/a.ts');
    expect(first).not.toBeNull();
    rmSync(first);

    const canary = join(base, 'canary.txt');
    writeFileSync(canary, 'canary\n');
    symlinkSync(canary, first);

    const second = writeReadSkeleton(source, stateRoot, 'src/a.ts');
    expect(second).toBe(first);
    // The write replaces the link itself; the file it pointed at is untouched.
    expect(lstatSync(second).isSymbolicLink()).toBe(false);
    expect(readFileSync(canary, 'utf8')).toBe('canary\n');
  });

  it.skipIf(process.platform === 'win32')('a link at the state skeleton folder refuses the write and leaves the outside folder empty', () => {
    const repo = join(base, 'repo-dir');
    mkdirSync(join(repo, 'src'), { recursive: true });
    const source = join(repo, 'src', 'a.ts');
    writeFileSync(source, tsSource(40, 72));
    const stateRoot = join(repo, '.omc');
    const outside = join(base, 'outside-skeleton');
    mkdirSync(outside);
    mkdirSync(join(stateRoot, 'state'), { recursive: true });
    symlinkSync(outside, join(stateRoot, 'state', 'skeleton'), 'dir');

    expect(writeReadSkeleton(source, stateRoot, 'src/a.ts')).toBeNull();
    expect(readdirSync(outside)).toEqual([]);
  });
});
