import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createHash } from 'crypto';

// The native ast-grep runtime is replaced by a wrapper so one test can make it unavailable.
const sgState = vi.hoisted(() => ({ available: true }));

vi.mock('../tools/ast-tools.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tools/ast-tools.js')>();
  return {
    ...actual,
    getSgModule: async () => (sgState.available ? actual.getSgModule() : null),
  };
});

import { extractSymbols } from '../lib/symbol-extract.js';

let dir: string;

function write(name: string, content: string): string {
  const path = join(dir, name);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
  return path;
}

beforeEach(() => {
  sgState.available = true;
  dir = mkdtempSync(join(tmpdir(), 'symbol-extract-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('extractSymbols', () => {
  it('lists a top-level function and a class method with their parent and signature', async () => {
    const path = write(
      'p.ts',
      'export function parse(x: string): number {\n  return x.length;\n}\n\nclass P {\n  run() {\n    return parse("a");\n  }\n}\n',
    );

    const result = await extractSymbols(path);

    expect(result).not.toBeNull();
    expect(result!.lang).toBe('typescript');
    expect(result!.defs).toContainEqual(
      expect.objectContaining({
        name: 'parse',
        kind: 'function',
        line: 1,
        endLine: 3,
        signature: 'export function parse(x: string): number',
      }),
    );
    expect(result!.defs).toContainEqual(expect.objectContaining({ name: 'P', kind: 'class', line: 5 }));
    expect(result!.defs).toContainEqual(expect.objectContaining({ name: 'run', kind: 'method', parent: 'P' }));
  });

  it('records identifiers of three or more characters as references with their line', async () => {
    const path = write('r.ts', 'const ab = 1;\nconst total = ab + count;\n');

    const result = await extractSymbols(path);

    const names = result!.refs.map((ref) => ref.name);
    expect(names).toContain('total');
    expect(names).toContain('count');
    expect(names).not.toContain('ab');
    expect(result!.refs).toContainEqual({ name: 'count', line: 2 });
  });

  it('gives a top-level const with an arrow value the kind function, and a plain const the kind const', async () => {
    const path = write('c.ts', 'export const greet = (who: string) => {\n  return who;\n};\nexport const LIMIT = 10;\n');

    const result = await extractSymbols(path);

    expect(result!.defs).toContainEqual(expect.objectContaining({ name: 'greet', kind: 'function' }));
    expect(result!.defs).toContainEqual(expect.objectContaining({ name: 'LIMIT', kind: 'const' }));
  });

  it('returns sha256, size and mtime of the file', async () => {
    const content = 'export interface Shape { area: number }\n';
    const path = write('s.ts', content);

    const result = await extractSymbols(path);

    expect(result!.sha256).toBe(createHash('sha256').update(content).digest('hex'));
    expect(result!.size).toBe(Buffer.byteLength(content));
    expect(result!.mtimeMs).toBeGreaterThan(0);
    expect(result!.defs).toContainEqual(expect.objectContaining({ name: 'Shape', kind: 'interface' }));
  });

  it('parses the source option instead of the file content, and the lang option instead of the extension', async () => {
    const path = write('plain.txt', 'nothing here\n');

    const result = await extractSymbols(path, {
      lang: 'python',
      source: 'class Engine:\n    def start(self):\n        pass\n',
    });

    expect(result!.lang).toBe('python');
    expect(result!.defs).toContainEqual(expect.objectContaining({ name: 'Engine', kind: 'class' }));
    expect(result!.defs).toContainEqual(expect.objectContaining({ name: 'start', kind: 'method', parent: 'Engine' }));
  });

  it('indexes Go functions, methods with their receiver type, and struct types', async () => {
    const path = write(
      'main.go',
      'package main\n\ntype Store struct {\n\tn int\n}\n\nfunc (s *Store) Save() {}\n\nfunc main() {}\n',
    );

    const result = await extractSymbols(path);

    expect(result!.defs).toContainEqual(expect.objectContaining({ name: 'Store', kind: 'struct' }));
    expect(result!.defs).toContainEqual(expect.objectContaining({ name: 'Save', kind: 'method', parent: 'Store' }));
    expect(result!.defs).toContainEqual(expect.objectContaining({ name: 'main', kind: 'function' }));
  });

  it('indexes Rust structs, impl methods with their type, and traits as interfaces', async () => {
    const path = write(
      'lib.rs',
      'pub struct Cache { size: usize }\n\nimpl Cache {\n    pub fn grow(&mut self) {}\n}\n\npub trait Shrink {\n    fn shrink(&self);\n}\n',
    );

    const result = await extractSymbols(path);

    expect(result!.defs).toContainEqual(expect.objectContaining({ name: 'Cache', kind: 'struct' }));
    expect(result!.defs).toContainEqual(expect.objectContaining({ name: 'grow', kind: 'method', parent: 'Cache' }));
    expect(result!.defs).toContainEqual(expect.objectContaining({ name: 'Shrink', kind: 'interface' }));
  });

  it('returns null for a file whose extension has no language', async () => {
    const path = write('notes.md', '# Title\n\nparse(x)\n');

    expect(await extractSymbols(path)).toBeNull();
  });

  it('returns null when the ast-grep runtime is not available', async () => {
    const path = write('a.ts', 'export function parse(): void {}\n');
    sgState.available = false;

    expect(await extractSymbols(path)).toBeNull();
  });
});
