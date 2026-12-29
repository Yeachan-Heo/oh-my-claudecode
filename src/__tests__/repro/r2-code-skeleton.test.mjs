/* global process */
// Audit position P02067 on scripts/lib/code-skeleton.mjs: writeReadSkeleton writes the skeleton through a link that a
// repository plants at `<state>/state/skeleton/<sha12>.<ext>`, so a full Read overwrites a file outside the state root.
// The first call names the file; the control shows that the second call reaches that same name.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeReadSkeleton } from '../../../scripts/lib/code-skeleton.mjs';

let base;
let savedHome;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'r2-code-skeleton-'));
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
  it('[P02067] control: the first call writes the skeleton under state/skeleton and names it', () => {
    const repo = join(base, 'repo-control');
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src', 'a.ts'), tsSource(40, 72));
    const first = writeReadSkeleton(join(repo, 'src', 'a.ts'), join(repo, '.omc'), 'src/a.ts');
    expect(first).not.toBeNull();
    expect(first.startsWith(join(repo, '.omc', 'state', 'skeleton') + '/')).toBe(true);
    expect(first.endsWith('.ts')).toBe(true);
  });

  it('[P02067] a skeleton write does not follow a link at the skeleton name out of the state root', () => {
    const repo = join(base, 'repo');
    mkdirSync(join(repo, 'src'), { recursive: true });
    const source = join(repo, 'src', 'a.ts');
    writeFileSync(source, tsSource(40, 72));
    const stateRoot = join(repo, '.omc');

    const first = writeReadSkeleton(source, stateRoot, 'src/a.ts');
    expect(first).not.toBeNull();
    rmSync(first);

    const canary = join(base, 'canary.txt');
    writeFileSync(canary, 'kanarek\n');
    symlinkSync(canary, first);

    const second = writeReadSkeleton(source, stateRoot, 'src/a.ts');
    expect(second).toBe(first);
    expect(readFileSync(canary, 'utf8')).toBe('kanarek\n');
  });
});
