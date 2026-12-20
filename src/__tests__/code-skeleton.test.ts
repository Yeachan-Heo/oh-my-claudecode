import { describe, expect, it } from 'vitest';
import * as sg from '@ast-grep/napi';

// @ts-expect-error Local hook helper is a JS module loaded directly by the tests.
import { codeSkeleton } from '../../scripts/lib/code-skeleton.mjs';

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
    expect(skeleton).toContain('    ...  # lines 5-11');
    expect(skeleton).toContain('class Box:');
    expect(skeleton).toContain('    def size(self):');
    expect(skeleton).toContain('        ...  # lines 15-21');
    expect(errorCount('Python', skeleton)).toBe(0);
  });

  it('returns null for a file without an elidable body and for an unsupported extension', () => {
    expect(codeSkeleton('/work/short.ts', 'export function f() {\n  return 1;\n}\n', 'short.ts')).toBeNull();
    expect(codeSkeleton('/work/notes.md', tsSource(40, 72), 'notes.md')).toBeNull();
  });
});
