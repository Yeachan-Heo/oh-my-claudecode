// Tests of skills/learn-codebase/scripts/list-sources.mjs: the manifest header, the pages of the text files that --next
// returns in bounded batches, and the progress file that lets an agent resume reading after a context compaction. The
// progress file lives under the OMC state root (OMC_STATE_DIR for a directory outside a repository). Each case builds a
// temporary directory without a git repository, so the script walks the tree itself; the git cases build a repository.
// Nothing is mocked: the script runs in a child process.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../skills/learn-codebase/scripts/list-sources.mjs', import.meta.url));

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// The state root of a directory outside a repository is OMC_STATE_DIR/non-git. The state directory sits inside the
// directory the script walks, so a listing that still shows the progress file is caught by the walk exclusion.
function stateOf(dir: string): string {
  return join(dir, 'omc-state');
}

function progressFilesUnder(stateRoot: string): string[] {
  const dir = join(stateRoot, 'learn-codebase');
  if (!existsSync(dir)) return [];
  return (readdirSync(dir, { recursive: true }) as string[])
    .filter((p) => p.endsWith('progress.json'))
    .map((p) => join(dir, p));
}

function progressOf(dir: string): string {
  const files = progressFilesUnder(join(stateOf(dir), 'non-git'));
  if (files.length !== 1) throw new Error(`expected one progress file, found ${files.length}`);
  return files[0];
}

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

// Runs the script with OMC_STATE_DIR set to stateDir, or unset when stateDir is null.
function run(
  cwd: string,
  args: string[],
  stateDir: string | null = stateOf(cwd),
  extraEnv: Record<string, string> = {},
) {
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PLUGIN_ROOT: '', ...extraEnv };
  if (stateDir === null) delete env.OMC_STATE_DIR;
  else env.OMC_STATE_DIR = stateDir;
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8', env });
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
    expect(existsSync(progressOf(dir))).toBe(true);
    const n = nextOf(dir);
    const paths = n.next.map((f) => f.path);
    expect(paths).toEqual(['c.md', 'my notes.md']);
    expect(n).toMatchObject({ read: 1, remaining: 2 });
    expect(paths.some((p) => p.startsWith('omc-state/'))).toBe(false);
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
    const progress = JSON.parse(readFileSync(progressOf(dir), 'utf8')) as { done: string[] };
    expect(progress.done).toEqual(['a.ts']);
  });

  it('refuses a path that is not a text file in the manifest', () => {
    const dir = makeRepo();
    const binary = run(dir, ['--done', 'b.bin']);
    expect(binary.status).toBe(1);
    expect(binary.stderr).toContain('b.bin');
    const missing = run(dir, ['--done', 'nope.ts']);
    expect(missing.status).toBe(1);
    expect(progressFilesUnder(join(stateOf(dir), 'non-git'))).toEqual([]);
  });

  it('refuses a call without an action', () => {
    const r = run(makeRepo(), []);
    expect(r.status).toBe(2);
  });

  it('writes the progress file under the OMC state root, not under the directory it runs in', () => {
    const dir = makeRepo();
    expect(run(dir, ['--done', 'a.ts']).status).toBe(0);
    expect(existsSync(join(dir, '.omc'))).toBe(false);
    expect(existsSync(progressOf(dir))).toBe(true);
  });

  it('from a subdirectory of a workspace, writes the progress file under the state root, not in the subdirectory', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'learn-codebase-ws-'));
    dirs.push(workspace);
    writeFileSync(join(workspace, '.omc-workspace'), '');
    const repo = join(workspace, 'repo-a');
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
    // With OMC_STATE_DIR set, a workspace state root is OMC_STATE_DIR/<workspace id>; the progress file is found under it.
    const state = join(workspace, 'state');
    expect(run(join(repo, 'src'), ['--done', 'a.ts'], state).status).toBe(0);
    const written = (readdirSync(state, { recursive: true }) as string[]).filter(
      (p) => p.includes('learn-codebase') && p.endsWith('progress.json'),
    );
    expect(written).toHaveLength(1);
    // The state root is the workspace's identifier, <basename>-<hash>, not the shared non-git directory.
    expect(written[0]).toContain(`${basename(workspace)}-`);
    expect(written[0]).not.toContain('non-git');
    expect(existsSync(join(repo, 'src', '.omc'))).toBe(false);
  });

  it('leaves the whole state root of a directory out of the listing, not only the progress file', () => {
    const dir = makeRepo();
    // Outside git the state root is OMC_STATE_DIR/non-git, and it sits inside the directory the script walks. Only the progress
    // file used to be left out, so the other files of the root were listed as sources.
    const root = join(stateOf(dir), 'non-git');
    mkdirSync(join(root, 'other'), { recursive: true });
    writeFileSync(join(root, 'session-state.json'), '{}\n');
    writeFileSync(join(root, 'other', 'note.md'), 'x\n');

    const n = nextOf(dir);

    expect(n.next.map((f) => f.path)).toEqual(['a.ts', 'c.md', 'my notes.md']);
    expect(n.files_text).toBe(3);
  });

  it('keeps progress separate for sibling repositories sharing a workspace state root', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'learn-codebase-ws-'));
    dirs.push(workspace);
    writeFileSync(join(workspace, '.omc-workspace'), '');
    const state = join(workspace, 'state');
    const repoA = join(workspace, 'repo-a');
    const repoB = join(workspace, 'repo-b');
    for (const repo of [repoA, repoB]) {
      mkdirSync(join(repo, 'src'), { recursive: true });
      writeFileSync(join(repo, 'src', 'index.ts'), `export const name = '${repo}` + `'\n`);
    }
    expect(run(repoA, ['--done', 'src/index.ts'], state).status).toBe(0);
    const a = JSON.parse(run(repoA, ['--next'], state).stdout) as Next;
    expect(a).toMatchObject({ files_text: 1, read: 1, remaining: 0 });
    const bRun = run(repoB, ['--next'], state);
    expect(bRun.status, bRun.stderr).toBe(0);
    const b = JSON.parse(bRun.stdout) as Next;
    expect(b).toMatchObject({ files_text: 1, read: 0, remaining: 1 });
    expect(b.next.map((f) => f.path)).toEqual(['src/index.ts']);
    expect(run(repoB, ['--done', 'src/index.ts'], state).status).toBe(0);
    const progressFiles = (readdirSync(state, { recursive: true }) as string[]).filter(
      (p) => p.includes('learn-codebase') && p.endsWith('progress.json'),
    );
    expect(progressFiles).toHaveLength(2);
  });
});

describe('learn-codebase list-sources.mjs in a git repository', () => {
  function makeGitRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), 'learn-codebase-git-'));
    dirs.push(dir);
    const git = (args: string[]) =>
      execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
        cwd: dir,
        stdio: 'ignore',
      });
    git(['init', '-q']);
    writeFileSync(join(dir, 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(dir, 'b.bin'), Buffer.from([0x41, 0x00, 0x42]));
    writeFileSync(join(dir, 'empty.txt'), '');
    writeFileSync(join(dir, 'gone.md'), '# gone\n');
    symlinkSync('a.ts', join(dir, 'link.ts'));
    git(['add', '-A']);
    git(['commit', '-qm', 'init']);
    // A tracked file that is gone from the working tree, and an untracked file that git does not list.
    rmSync(join(dir, 'gone.md'));
    writeFileSync(join(dir, 'untracked.md'), 'not added\n');
    return dir;
  }

  it('lists only the tracked regular text files that exist, and skips a deleted tracked file and a symlink', () => {
    const dir = makeGitRepo();
    const m = manifestOf(dir);
    expect(m.header.files_text).toBe(1);
    expect(m.binary).toEqual(['b.bin']);
    expect(m.empty).toEqual(['empty.txt']);
    const n = nextOf(dir);
    expect(n.next.map((f) => f.path)).toEqual(['a.ts']);
  });

  it('does not list an untracked file, and refuses to mark a deleted tracked file done', () => {
    const dir = makeGitRepo();
    expect(nextOf(dir).next.map((f) => f.path)).not.toContain('untracked.md');
    const r = run(dir, ['--done', 'gone.md']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('gone.md');
  });

  it.each([
    { name: 'truncated progress JSON', content: '{"done":[', diagnostic: 'progress file is not valid JSON' },
    { name: 'missing done field', content: '{}', diagnostic: 'has no "done" array' },
    { name: 'non-array done field', content: '{"done":"a.ts"}', diagnostic: 'has no "done" array' },
  ])('fails closed on $name for both --next and --done without changing progress', ({ content, diagnostic }) => {
    const dir = makeRepo();
    expect(run(dir, ['--done', 'a.ts']).status).toBe(0);
    const progressFile = progressOf(dir);
    writeFileSync(progressFile, content);

    for (const args of [['--next'], ['--done', 'c.md']]) {
      const r = run(dir, args);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(diagnostic);
      expect(r.stdout).toBe('');
      expect(readFileSync(progressFile, 'utf8')).toBe(content);
    }
  });

  it.skipIf(process.platform === 'win32')('forces the C locale when classifying a non-Git directory', () => {
    const dir = makeRepo();
    const fakeBin = mkdtempSync(join(tmpdir(), 'learn-codebase-bin-'));
    dirs.push(fakeBin);
    const fakeGit = join(fakeBin, 'git');
    writeFileSync(
      fakeGit,
      [
        '#!/bin/sh',
        'if [ "$LC_ALL" = "C" ]; then',
        "  printf '%s\\n' 'fatal: not a git repository (or any of the parent directories): .git' >&2",
        'else',
        "  printf '%s\\n' 'fatal: Kein Git-Repository (oder eines der übergeordneten Verzeichnisse): .git' >&2",
        'fi',
        'exit 128',
        '',
      ].join('\n'),
    );
    chmodSync(fakeGit, 0o755);

    const r = run(dir, ['--manifest'], stateOf(dir), {
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      LC_ALL: 'de_DE.UTF-8',
    });
    expect(r.status, r.stderr).toBe(0);
    expect((JSON.parse(r.stdout) as Manifest).header.files_text).toBe(3);
  });

  it('fails closed with a git rev-parse diagnostic when git is not on PATH', () => {
    const dir = makeRepo();
    const state = stateOf(dir);
    expect(run(dir, ['--done', 'a.ts'], state).status).toBe(0);
    const progressFile = progressOf(dir);
    const before = readFileSync(progressFile, 'utf8');
    const emptyBin = mkdtempSync(join(tmpdir(), 'learn-codebase-bin-'));
    dirs.push(emptyBin);

    const r = run(dir, ['--manifest'], state, { PATH: emptyBin });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('git rev-parse failed');
    expect(r.stdout).toBe('');
    expect(readFileSync(progressFile, 'utf8')).toBe(before);
  });

  it('reports a git listing failure instead of walking untracked files when the index is corrupt', () => {
    const dir = makeGitRepo();
    writeFileSync(join(dir, '.git', 'index'), 'corrupt index');
    const r = run(dir, ['--manifest']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('git ls-files failed');
    expect(r.stdout).toBe('');
  });

  it.skipIf(process.platform === 'win32')('fails closed on unexpected git rev-parse errors without changing progress', () => {
    const dir = makeRepo();
    const state = stateOf(dir);
    expect(run(dir, ['--done', 'a.ts'], state).status).toBe(0);
    const progressFile = progressOf(dir);
    const before = readFileSync(progressFile, 'utf8');
    const fakeBin = mkdtempSync(join(tmpdir(), 'learn-codebase-bin-'));
    dirs.push(fakeBin);
    const fakeGit = join(fakeBin, 'git');
    writeFileSync(
      fakeGit,
      [
        '#!/bin/sh',
        "printf '%s\\n' 'fatal: detected dubious ownership in repository at /tmp/repo' >&2",
        'exit 128',
        '',
      ].join('\n'),
    );
    chmodSync(fakeGit, 0o755);

    const r = run(dir, ['--manifest'], state, { PATH: `${fakeBin}:${process.env.PATH ?? ''}` });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('git rev-parse failed');
    expect(r.stderr).toContain('dubious ownership');
    expect(r.stdout).toBe('');
    expect(readFileSync(progressFile, 'utf8')).toBe(before);
  });

  it.skipIf(process.platform === 'win32')('preserves literal backslashes in tracked POSIX file names', () => {
    const dir = mkdtempSync(join(tmpdir(), 'learn-codebase-git-'));
    dirs.push(dir);
    const git = (args: string[]) =>
      execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
        cwd: dir,
        stdio: 'ignore',
      });
    git(['init', '-q']);
    writeFileSync(join(dir, 'literal\\name.ts'), 'export const literal = 1;\n');
    writeFileSync(join(dir, 'normal.ts'), 'export const normal = 1;\n');
    git(['add', '-A']);
    git(['commit', '-qm', 'init']);

    const m = manifestOf(dir);
    expect(m.header.files_text).toBe(2);
    const n = nextOf(dir);
    expect(n.next.map((f) => f.path)).toEqual(['literal\\name.ts', 'normal.ts']);
    expect(run(dir, ['--done', 'literal\\name.ts']).status).toBe(0);
    const after = nextOf(dir);
    expect(after).toMatchObject({ files_text: 2, read: 1, remaining: 1 });
    expect(after.next.map((f) => f.path)).toEqual(['normal.ts']);
  });

  it('anchors source paths and progress to the repository root when resumed from a subdirectory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'learn-codebase-git-subdir-'));
    dirs.push(dir);
    const state = join(dir, 'omc-state');
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'a.ts'), 'export const root = 1;\n');
    writeFileSync(join(dir, 'src', 'a.ts'), 'export const nested = 2;\n');
    const git = (args: string[]) =>
      execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
        cwd: dir,
        stdio: 'ignore',
      });
    git(['init', '-q']);
    git(['add', '-A']);
    git(['commit', '-qm', 'init']);

    expect(run(dir, ['--done', 'a.ts'], state).status).toBe(0);
    const subdirRun = run(join(dir, 'src'), ['--next'], state);
    expect(subdirRun.status, subdirRun.stderr).toBe(0);
    const subdirNext = JSON.parse(subdirRun.stdout) as Next;
    expect(subdirNext).toMatchObject({ files_text: 2, read: 1, remaining: 1 });
    expect(subdirNext.next.map((f) => f.path)).toEqual(['src/a.ts']);

    expect(run(join(dir, 'src'), ['--done', 'src/a.ts'], state).status).toBe(0);
    const rootRun = run(dir, ['--next'], state);
    expect(rootRun.status, rootRun.stderr).toBe(0);
    expect(JSON.parse(rootRun.stdout) as Next).toMatchObject({ files_text: 2, read: 2, remaining: 0 });
  });
});
