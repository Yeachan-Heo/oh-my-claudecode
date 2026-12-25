import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as sg from '@ast-grep/napi';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { setSecret } from '../../scripts/lib/secret-store.mjs';

// @ts-expect-error Local hook helper is a JS module loaded directly by the tests.
import { codeSkeleton, writeReadSkeleton } from '../../scripts/lib/code-skeleton.mjs';

function errorCount(language: 'TypeScript' | 'Python', source: string): number {
  let count = 0;
  const stack = [sg.parse(sg.Lang[language], source).root()];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) break;
    if (node.kind() === 'ERROR') count++;
    stack.push(...node.children());
  }
  return count;
}

function tsSource(functions: number, bodyLines: number): string {
  const out = ['// fixture module', "import { helper } from './helper';", ''];
  for (let f = 1; f <= functions; f++) {
    out.push(`export function fn${f}(a: number): number {`);
    for (let i = 0; i < bodyLines; i++) out.push(`  const v${i} = helper(a + ${i});`);
    out.push('  return a;', '}', '');
  }
  return `${out.join('\n')}\n`;
}

describe('code skeleton of a large source file (OMC_READ_SKELETON)', () => {
  it('keeps every signature and cuts the bodies of a 3000 line TypeScript file to a quarter or less', () => {
    const original = tsSource(40, 72);
    expect(original.split('\n').length).toBeGreaterThan(2900);

    const skeleton: string = codeSkeleton('/work/big.ts', original, 'big.ts');
    expect(skeleton).not.toBeNull();
    expect(skeleton.startsWith('// skeleton of big.ts; line numbers in markers refer to the original\n')).toBe(true);
    expect(Buffer.byteLength(skeleton, 'utf8')).toBeLessThanOrEqual(Buffer.byteLength(original, 'utf8') / 4);

    for (let f = 1; f <= 40; f++) {
      expect(skeleton).toContain(`export function fn${f}(a: number): number {`);
    }
    expect(skeleton.match(/Read offset=\d+ limit=\d+/g)).toHaveLength(40);
    expect(errorCount('TypeScript', skeleton)).toBe(errorCount('TypeScript', original));
  });

  it('writes markers whose original line range covers exactly the elided body', () => {
    const original = tsSource(3, 10);
    const lines = original.split('\n');
    const skeleton: string = codeSkeleton('/work/small.ts', original, 'small.ts');

    const markers = [...skeleton.matchAll(/\{ \/\* … (\d+) lines elided \(L(\d+)-L(\d+)\); Read offset=(\d+) limit=(\d+) \*\/ \}/g)];
    expect(markers).toHaveLength(3);
    for (const [, count, start, end, offset, limit] of markers) {
      const s = Number(start);
      const e = Number(end);
      expect(Number(count)).toBe(e - s + 1);
      expect(Number(offset)).toBe(s);
      expect(Number(limit)).toBe(e - s + 1);
      expect(lines[s - 1].trimEnd().endsWith('{')).toBe(true);
      expect(lines[e - 1].trim()).toBe('}');
    }
  });

  it('keeps the decorators and the signatures of Python functions and re-parses without error nodes', () => {
    const original = [
      'import os',
      '',
      '@decorator',
      'def run(a, b):',
      '    total = 0',
      '    for i in range(a):',
      '        total += i',
      '        total -= b',
      '        total *= 2',
      '    print(total)',
      '    return total',
      '',
      'class Box:',
      '    def size(self):',
      '        value = os.getpid()',
      '        value += 1',
      '        value += 2',
      '        value += 3',
      '        value += 4',
      '        value += 5',
      '        return value',
      '',
    ].join('\n');

    const skeleton: string = codeSkeleton('/work/run.py', original, 'run.py');
    expect(skeleton).not.toBeNull();
    expect(skeleton.startsWith('# skeleton of run.py; line numbers in markers refer to the original\n')).toBe(true);
    expect(skeleton).toContain('@decorator');
    expect(skeleton).toContain('def run(a, b):');
    expect(skeleton).toContain('    ...  # lines 5-11; Read offset=5 limit=7');
    expect(skeleton).toContain('class Box:');
    expect(skeleton).toContain('    def size(self):');
    expect(skeleton).toContain('        ...  # lines 15-21');
    expect(errorCount('Python', skeleton)).toBe(0);
  });

  it('leaves the second of two callback bodies on one line in full, and never repeats that line', () => {
    const steps = (n: number) =>
      Array.from({ length: 6 }, (_, i) => `      results.push(transform(item${i}, options${n}, { strict: true, label: 'step ${n}.${i}' }));`);
    const original = [
      'const pending = Promise.resolve(1)',
      '  .then((v) => {',
      ...steps(1),
      '  }).catch((e) => {',
      ...steps(2),
      '  });',
      '',
    ].join('\n');

    const skeleton: string = codeSkeleton('/work/shared.ts', original, 'shared.ts');
    expect(skeleton).not.toBeNull();
    expect(skeleton.split('}).catch((e) => {')).toHaveLength(2);
    expect(skeleton).toContain("      results.push(transform(item5, options2, { strict: true, label: 'step 2.5' }));");
  });

  it('returns null when the markers do not shorten the file', () => {
    const flat = Array.from(
      { length: 30 },
      (_, i) =>
        `export function fn${i}(a: number, b: number, c: string, d: string, e: string, f: string): Promise<number> {\n` +
        '  x();\n  x();\n  x();\n  x();\n  return 1;\n}\n',
    ).join('');
    expect(codeSkeleton('/work/flat.ts', flat, 'flat.ts')).toBeNull();
  });

  it('skips a source over 1,000,000 characters', () => {
    const huge = tsSource(500, 72);
    expect(huge.length).toBeGreaterThan(1_000_000);
    expect(codeSkeleton('/work/huge.ts', huge, 'huge.ts')).toBeNull();
  });

  it('does not overflow the stack on a flat array of 200,000 elements and still returns the skeleton', () => {
    // The body is long enough that the array does not fill the whole file: the share check passes and the tree walk runs.
    const data = `const data = [${Array.from({ length: 200_000 }, () => '0').join(',')}];\n`;
    const body = Array.from({ length: 20_000 }, () => '  a += 1;').join('\n');
    const source = `${data}function run(a) {\n${body}\n  return a;\n}\n`;
    const skeleton = codeSkeleton('/work/data.js', source, 'data.js');
    expect(skeleton).not.toBeNull();
    expect(skeleton).toContain('function run(a) {');
  });

  it('returns null for a file without an elidable body and for an unsupported extension', () => {
    expect(codeSkeleton('/work/short.ts', 'export function f() {\n  return 1;\n}\n', 'short.ts')).toBeNull();
    expect(codeSkeleton('/work/notes.md', tsSource(40, 72), 'notes.md')).toBeNull();
  });
});

describe('the read skeleton with a stored secret (OMC_ENABLE_TOOLS=secrets)', () => {
  const VALUE = 'sk-skeleton-secret-5d1e';
  let home: string;
  let root: string;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = { OMC_HOME: process.env.OMC_HOME, OMC_ENABLE_TOOLS: process.env.OMC_ENABLE_TOOLS };
    home = mkdtempSync(join(tmpdir(), 'omc-skeleton-home-'));
    root = mkdtempSync(join(tmpdir(), 'omc-skeleton-root-'));
    process.env.OMC_HOME = home;
    process.env.OMC_ENABLE_TOOLS = 'secrets';
    setSecret(join(home, 'secrets'), { name: 'SKELETON_KEY', kind: 'env', value: VALUE });
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  it('keeps the value out of a signature in the skeleton file under state/skeleton', () => {
    const original = tsSource(40, 72).replace('export function fn1(a: number): number {', `export function fn1(a: number, token = '${VALUE}'): number {`);
    const file = join(root, 'big.ts');
    writeFileSync(file, original);
    expect(codeSkeleton(file, original, 'big.ts')).toContain(VALUE);

    const written: string | null = writeReadSkeleton(file, root, 'big.ts');
    expect(written).not.toBeNull();
    expect(written).toContain(join('state', 'skeleton'));
    const text = readFileSync(written as string, 'utf-8');
    expect(text).toContain("export function fn1(a: number, token = '[REDACTED]'): number {");
    expect(text).not.toContain(VALUE);
  });
});

describe.skipIf(process.platform === 'win32')('writeReadSkeleton with links shipped by the repository', () => {
  let root: string;
  let file: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-skeleton-link-'));
    file = join(root, 'big.ts');
    writeFileSync(file, tsSource(40, 72));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('replaces a link at the skeleton path and leaves its target alone', () => {
    const state = join(root, '.omc');
    const written = writeReadSkeleton(file, state, 'big.ts') as string;
    const victim = join(root, 'victim');
    writeFileSync(victim, 'keep me');
    rmSync(written);
    symlinkSync(victim, written);

    expect(writeReadSkeleton(file, state, 'big.ts')).toBe(written);
    expect(readFileSync(victim, 'utf-8')).toBe('keep me');
    expect(lstatSync(written).isFile()).toBe(true);
  });

  it('writes no skeleton through a linked skeleton directory', () => {
    const state = join(root, '.omc');
    const outside = join(root, 'outside');
    mkdirSync(outside);
    mkdirSync(join(state, 'state'), { recursive: true });
    symlinkSync(outside, join(state, 'state', 'skeleton'));

    expect(writeReadSkeleton(file, state, 'big.ts')).toBeNull();
    expect(readdirSync(outside)).toEqual([]);
  });
});
