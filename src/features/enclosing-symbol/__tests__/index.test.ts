import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { astGrepStatus, enclosingSymbols, MAX_FILE_BYTES, syntaxErrorLines } from '../index.js';

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-enclosing-'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function fixture(name: string, text: string): string {
  const file = join(dir, name);
  writeFileSync(file, text);
  return file;
}

describe('enclosingSymbols', () => {
  it('reports the function that holds a line, with its line range', () => {
    const file = fixture('a.ts', 'function alpha() {\n  const x = 1;\n  return needle(x);\n}\n');
    const result = enclosingSymbols(file, [3]);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.symbols.get(3)).toEqual({ name: 'alpha', kind: 'function', startLine: 1, endLine: 4 });
  });

  it('picks the deepest symbol: a method inside a class', () => {
    const file = fixture('box.ts', 'class Box {\n  area() {\n    return 1;\n  }\n}\n');
    const result = enclosingSymbols(file, [1, 3]);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.symbols.get(1)).toEqual({ name: 'Box', kind: 'class', startLine: 1, endLine: 5 });
    expect(result.symbols.get(3)).toEqual({ name: 'area', kind: 'function', startLine: 2, endLine: 4 });
  });

  it('gives null for a line outside every symbol', () => {
    const file = fixture('top.ts', 'const top = 1;\nfunction f() {\n  return top;\n}\n');
    const result = enclosingSymbols(file, [1]);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.symbols.get(1)).toBeNull();
  });

  it('names an arrow function bound by a variable declarator', () => {
    const file = fixture('beta.ts', 'const beta = () => {\n  return 2;\n};\n');
    const result = enclosingSymbols(file, [2]);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.symbols.get(2)).toEqual({ name: 'beta', kind: 'function', startLine: 1, endLine: 3 });
  });

  it.each([
    ['as expression', 'function outer() {\n  const f = (() => {\n    return 1;\n  }) as Foo;\n  return f;\n}\n', 3],
    ['function expression with as', 'function outer() {\n  const f = function () {\n    return 1;\n  } as Foo;\n  return f;\n}\n', 3],
    ['satisfies expression', 'function outer() {\n  const f = function () {\n    return 1;\n  } satisfies Foo;\n  return f;\n}\n', 3],
    ['parentheses', 'function outer() {\n  const f = (() => {\n    return 1;\n  });\n  return f;\n}\n', 3],
    ['non-null assertion', 'function outer() {\n  const f = function () {\n    return 1;\n  }!;\n  return f;\n}\n', 3],
    ['as expression with no outer function', 'const f = (() => {\n  return 1;\n}) as Foo;\n', 2],
  ])('names a bound function wrapped in %s by its variable, not by the outer function', (label, text, line) => {
    const file = fixture(`wrapped-${label.replace(/\W+/g, '-')}.ts`, text);
    const result = enclosingSymbols(file, [line]);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.symbols.get(line)).toEqual(expect.objectContaining({ name: 'f', kind: 'function' }));
  });

  it('reads Python definitions', () => {
    const file = fixture('p.py', 'def f():\n    return 1\n');
    const result = enclosingSymbols(file, [2]);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.symbols.get(2)).toEqual({ name: 'f', kind: 'function', startLine: 1, endLine: 2 });
  });

  it('skips a language it does not read', () => {
    const file = fixture('README.md', '# needle\n');
    expect(enclosingSymbols(file, [1])).toEqual({ status: 'skipped', reason: 'unsupported' });
  });

  it('skips a file above the size limit without parsing it', () => {
    const file = join(dir, 'big.ts');
    writeFileSync(file, 'x'.repeat(MAX_FILE_BYTES + 1));
    expect(enclosingSymbols(file, [1])).toEqual({ status: 'skipped', reason: 'size' });
  });

  it('reports whether ast-grep loads in this process', () => {
    const status = astGrepStatus();
    expect(status.available).toBe(true);
  });
});

describe('syntaxErrorLines', () => {
  it('reports the line and column of an ERROR node', () => {
    const file = fixture('bad.py', 'def f(:\n    pass\n');
    const result = syntaxErrorLines(file);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0].line).toBe(1);
  });

  it.each([
    ['clean.js', "const s = '';\nfunction f() {}\nclass C {}\n"],
    ['clean.ts', "export const s: string = '';\ninterface I {}\n"],
    ['clean.tsx', 'export const v = <div />;\n'],
    ['clean.go', 'package main\n\nfunc f() {}\n'],
    ['clean-empty-block.py', 'class C:\n    pass\n\n\n'],
  ])('reports no error for %s with empty strings, empty blocks and a trailing newline', (name, text) => {
    expect(syntaxErrorLines(fixture(name, text))).toEqual({ status: 'ok', errors: [] });
  });

  it('reports no error for code that parses', () => {
    const file = fixture('good.py', 'def f():\n    return 1\n');
    expect(syntaxErrorLines(file)).toEqual({ status: 'ok', errors: [] });
  });

  it('skips a language it does not read', () => {
    const file = fixture('notes.md', '# needle\n');
    expect(syntaxErrorLines(file)).toEqual({ status: 'skipped', reason: 'unsupported' });
  });
});
