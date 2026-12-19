// Tests of skills/learn-codebase/scripts/list-sources.mjs: the manifest of every text source file split into pages, and
// the progress file that lets an agent resume reading after a context compaction. Each case builds a temporary
// directory without a git repository, so the script walks the tree itself. Nothing is mocked: the script runs in a
// child process.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../skills/learn-codebase/scripts/list-sources.mjs', import.meta.url));
const PROGRESS = join('.omc', 'learn-codebase', 'progress.json');

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'learn-codebase-'));
  dirs.push(dir);
  const longSource = Array.from({ length: 1200 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n') + '\n';
  writeFileSync(join(dir, 'a.ts'), longSource);
  writeFileSync(join(dir, 'b.bin'), Buffer.from([0x41, 0x00, 0x42]));
  writeFileSync(join(dir, 'c.md'), 'one\ntwo\nthree\n');
  writeFileSync(join(dir, 'empty.txt'), '');
  writeFileSync(join(dir, 'my notes.md'), 'a note\n');
  return dir;
}

function run(cwd: string, args: string[]) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

type Manifest = {
  header: { files_text: number; files_binary: number; files_empty: number; bytes_text: number; tokens_estimate: number; page_lines: number };
  files: Array<{ path: string; kind: string; bytes: number; lines: number; pages: number[][] }>;
};

function manifestOf(cwd: string): Manifest {
  const r = run(cwd, ['--manifest']);
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as Manifest;
}

function fileEntry(m: Manifest, path: string) {
  const entry = m.files.find((f) => f.path === path);
  expect(entry, `${path} is listed`).toBeDefined();
  return entry!;
}

describe('learn-codebase list-sources.mjs --manifest', () => {
  it('splits a text file into pages of 500 lines and reports its line count', () => {
    const m = manifestOf(makeRepo());
    expect(fileEntry(m, 'a.ts')).toMatchObject({ kind: 'text', lines: 1200, pages: [[1, 500], [501, 1000], [1001, 1200]] });
    expect(fileEntry(m, 'c.md')).toMatchObject({ kind: 'text', lines: 3, pages: [[1, 3]] });
  });

  it('classifies a file with a NUL byte as binary and an empty file as empty', () => {
    const m = manifestOf(makeRepo());
    expect(fileEntry(m, 'b.bin').kind).toBe('binary');
    expect(fileEntry(m, 'empty.txt').kind).toBe('empty');
  });

  it('lists a file whose name contains a space', () => {
    const m = manifestOf(makeRepo());
    expect(fileEntry(m, 'my notes.md').kind).toBe('text');
  });

  it('counts text files in the header and estimates tokens as ceil(bytes / 4) over text bytes', () => {
    const m = manifestOf(makeRepo());
    const textBytes = m.files.filter((f) => f.kind === 'text').reduce((sum, f) => sum + f.bytes, 0);
    expect(m.header.files_text).toBe(3);
    expect(m.header.files_binary).toBe(1);
    expect(m.header.files_empty).toBe(1);
    expect(m.header.bytes_text).toBe(textBytes);
    expect(m.header.tokens_estimate).toBe(Math.ceil(textBytes / 4));
    expect(m.header.page_lines).toBe(500);
  });
});

describe('learn-codebase list-sources.mjs --done and --remaining', () => {
  it('--remaining lists every unread text file and drops a file marked with --done', () => {
    const dir = makeRepo();
    expect(run(dir, ['--done', 'a.ts']).status).toBe(0);

    const r = run(dir, ['--remaining']);
    expect(r.status, r.stderr).toBe(0);
    const paths = (JSON.parse(r.stdout).remaining as Array<{ path: string }>).map((f) => f.path);
    expect(paths).toContain('c.md');
    expect(paths).toContain('my notes.md');
    expect(paths).not.toContain('a.ts');
    expect(paths).not.toContain('b.bin');
    expect(paths).not.toContain('empty.txt');
    expect(paths).not.toContain(PROGRESS.replaceAll('\\', '/'));
  });

  it('records a file once however many times it is marked done', () => {
    const dir = makeRepo();
    expect(run(dir, ['--done', 'a.ts']).status).toBe(0);
    expect(run(dir, ['--done', 'a.ts']).status).toBe(0);
    const progress = JSON.parse(readFileSync(join(dir, PROGRESS), 'utf8')) as { done: string[] };
    expect(progress.done).toEqual(['a.ts']);
  });

  it('refuses --done for a path that is not a text file in the manifest', () => {
    const dir = makeRepo();
    const binary = run(dir, ['--done', 'b.bin']);
    expect(binary.status).toBe(1);
    expect(binary.stderr).toContain('b.bin');
    const missing = run(dir, ['--done', 'nope.ts']);
    expect(missing.status).toBe(1);
    expect(existsSync(join(dir, PROGRESS))).toBe(false);
  });

  it('refuses a call without an action', () => {
    const r = run(makeRepo(), []);
    expect(r.status).toBe(2);
  });
});
