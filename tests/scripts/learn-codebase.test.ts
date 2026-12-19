// Tests of skills/learn-codebase/scripts/list-sources.mjs: the manifest header, the pages of the text files that --next
// returns in bounded batches, and the progress file that lets an agent resume reading after a context compaction. Each
// case builds a temporary directory without a git repository, so the script walks the tree itself. Nothing is mocked:
// the script runs in a child process.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

function addNotes(dir: string, count: number): void {
  for (let i = 0; i < count; i += 1) writeFileSync(join(dir, `note-${String(i).padStart(3, '0')}.md`), 'x\n');
}

function run(cwd: string, args: string[]) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

type Manifest = {
  header: { files_text: number; files_binary: number; files_empty: number; bytes_text: number; tokens_estimate: number; page_lines: number };
  binary: string[];
  empty: string[];
};

type Next = {
  files_text: number;
  read: number;
  remaining: number;
  next: Array<{ path: string; lines: number; pages: number[][] }>;
};

function manifestOf(cwd: string): Manifest {
  const r = run(cwd, ['--manifest']);
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as Manifest;
}

function nextOf(cwd: string, args: string[] = ['--next']): Next {
  const r = run(cwd, args);
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as Next;
}

describe('learn-codebase list-sources.mjs --manifest', () => {
  it('counts the files by kind and estimates tokens as ceil(bytes / 4) over text bytes', () => {
    const dir = makeRepo();
    const m = manifestOf(dir);
    const textBytes = ['a.ts', 'c.md', 'my notes.md'].reduce((sum, f) => sum + statSync(join(dir, f)).size, 0);
    expect(m.header.files_text).toBe(3);
    expect(m.header.files_binary).toBe(1);
    expect(m.header.files_empty).toBe(1);
    expect(m.header.bytes_text).toBe(textBytes);
    expect(m.header.tokens_estimate).toBe(Math.ceil(textBytes / 4));
    expect(m.header.page_lines).toBe(500);
  });

  it('names the binary and empty files and does not list text files', () => {
    const m = manifestOf(makeRepo());
    expect(m.binary).toEqual(['b.bin']);
    expect(m.empty).toEqual(['empty.txt']);
    expect(Object.keys(m)).toEqual(['header', 'binary', 'empty']);
  });

  it('stays small however many text files there are', () => {
    const dir = makeRepo();
    addNotes(dir, 300);
    const r = run(dir, ['--manifest']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.length).toBeLessThan(1000);
    expect((JSON.parse(r.stdout) as Manifest).header.files_text).toBe(303);
  });
});

describe('learn-codebase list-sources.mjs --next', () => {
  it('splits a text file into pages of 500 lines and reports its line count', () => {
    const n = nextOf(makeRepo());
    expect(n.next.find((f) => f.path === 'a.ts')).toEqual({ path: 'a.ts', lines: 1200, pages: [[1, 500], [501, 1000], [1001, 1200]] });
    expect(n.next.find((f) => f.path === 'c.md')).toEqual({ path: 'c.md', lines: 3, pages: [[1, 3]] });
  });

  it('lists text files in manifest order, without binary or empty files', () => {
    const n = nextOf(makeRepo());
    expect(n.next.map((f) => f.path)).toEqual(['a.ts', 'c.md', 'my notes.md']);
    expect(n).toMatchObject({ files_text: 3, read: 0, remaining: 3 });
  });

  it('returns at most N files and the count still remaining, so a batch can be read and marked before the next', () => {
    const dir = makeRepo();
    const first = nextOf(dir, ['--next', '2']);
    expect(first.next.map((f) => f.path)).toEqual(['a.ts', 'c.md']);
    expect(first.remaining).toBe(3);
    expect(run(dir, ['--done', 'a.ts']).status).toBe(0);
    expect(run(dir, ['--done', 'c.md']).status).toBe(0);
    expect(nextOf(dir, ['--next', '2'])).toMatchObject({ read: 2, remaining: 1, next: [{ path: 'my notes.md' }] });
  });

  it('returns 20 files by default and its output stays bounded when there are hundreds of files', () => {
    const dir = makeRepo();
    addNotes(dir, 300);
    const r = run(dir, ['--next']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.length).toBeLessThan(4000);
    const n = JSON.parse(r.stdout) as Next;
    expect(n.next).toHaveLength(20);
    expect(n.remaining).toBe(303);
  });

  it('drops a file marked with --done, and does not list the progress file', () => {
    const dir = makeRepo();
    expect(run(dir, ['--done', 'a.ts']).status).toBe(0);
    const n = nextOf(dir);
    const paths = n.next.map((f) => f.path);
    expect(paths).toEqual(['c.md', 'my notes.md']);
    expect(n).toMatchObject({ read: 1, remaining: 2 });
    expect(paths).not.toContain(PROGRESS.replaceAll('\\', '/'));
  });

  it('refuses a count outside 1 to 100', () => {
    const dir = makeRepo();
    for (const count of ['0', '101', 'x']) {
      const r = run(dir, ['--next', count]);
      expect(r.status, count).toBe(2);
    }
  });
});

describe('learn-codebase SKILL.md', () => {
  // Each bash call runs in a fresh shell, so a call that uses $H must set it itself.
  it('starts every bash block that runs the script with the locator line', () => {
    const skill = readFileSync(fileURLToPath(new URL('../../skills/learn-codebase/SKILL.md', import.meta.url)), 'utf8');
    const blocks = [...skill.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]);
    const calls = blocks.filter((block) => block.includes('node "$H/scripts/list-sources.mjs"'));
    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (const block of calls) expect(block).toContain('for H in');
  });
});

describe('learn-codebase list-sources.mjs --done', () => {
  it('records a file once however many times it is marked done', () => {
    const dir = makeRepo();
    expect(run(dir, ['--done', 'a.ts']).status).toBe(0);
    expect(run(dir, ['--done', 'a.ts']).status).toBe(0);
    const progress = JSON.parse(readFileSync(join(dir, PROGRESS), 'utf8')) as { done: string[] };
    expect(progress.done).toEqual(['a.ts']);
  });

  it('refuses a path that is not a text file in the manifest', () => {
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
