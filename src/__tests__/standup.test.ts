import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const STANDUP = join(REPO_ROOT, 'skills', 'standup', 'scripts', 'standup.mjs');
const SKILL_MD = join(REPO_ROOT, 'skills', 'standup', 'SKILL.md');
const AGENT_BRIEF = join(REPO_ROOT, 'skills', 'standup', 'agent-brief.md');
const posixIt = process.platform === 'win32' ? it.skip : it;
const linuxIt = process.platform === 'linux' ? it : it.skip;

const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Standup Test',
  GIT_AUTHOR_EMAIL: 'standup@example.test',
  GIT_COMMITTER_NAME: 'Standup Test',
  GIT_COMMITTER_EMAIL: 'standup@example.test',
};

let tempRoots: string[] = [];

afterEach(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
  tempRoots = [];
});

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-standup-'));
  tempRoots.push(dir);
  return dir;
}

function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    env: { ...process.env, ...GIT_IDENTITY, ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function commitAt(cwd: string, message: string, epochSeconds: number): void {
  const date = `@${epochSeconds} +0000`;
  git(cwd, ['commit', '-q', '-m', message], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
}

// A repository with one commit on its default branch.
function makeRepo(root: string): string {
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, ['init', '-q']);
  writeFileSync(join(repo, 'README.md'), 'base\n');
  git(repo, ['add', 'README.md']);
  commitAt(repo, 'init', Math.floor(Date.now() / 1000) - 10_800);
  return repo;
}

// A repository with two extra worktrees on feat-a and feat-b, committed an hour apart.
function makeWorktreeRepo(): { repo: string; wtA: string; wtB: string; mainBranch: string } {
  const root = tempRoot();
  const repo = makeRepo(root);
  const now = Math.floor(Date.now() / 1000);
  const mainBranch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();

  const wtA = join(root, 'wt-a');
  git(repo, ['worktree', 'add', '-q', '-b', 'feat-a', wtA]);
  writeFileSync(join(wtA, 'a.txt'), 'a\n');
  git(wtA, ['add', 'a.txt']);
  commitAt(wtA, 'feat a', now - 7_200);

  const wtB = join(root, 'wt-b');
  git(repo, ['worktree', 'add', '-q', '-b', 'feat-b', wtB]);
  writeFileSync(join(wtB, 'b.txt'), 'b\n');
  git(wtB, ['add', 'b.txt']);
  commitAt(wtB, 'feat b', now - 3_600);

  return { repo, wtA, wtB, mainBranch };
}

function roomPath(repo: string): string {
  return join(repo, '.git', 'omc-standup', 'STANDUP.md');
}

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

function childEnv(extra: Record<string, string>, path?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.OMC_STANDUP_FILE;
  delete env.STANDUP_AGENT;
  delete env.OMC_STANDUP_LOCK_STALE_MS;
  if (path !== undefined) env.PATH = path;
  Object.assign(env, extra);
  return env;
}

function standup(cwd: string, args: string[], extra: Record<string, string> = {}, path?: string): RunResult {
  const result = spawnSync(process.execPath, [STANDUP, ...args], {
    cwd,
    env: childEnv(extra, path),
    encoding: 'utf8',
  });
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

function standupAsync(cwd: string, args: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [STANDUP, ...args], {
      cwd,
      env: childEnv({}),
      stdio: 'ignore',
    });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? -1));
  });
}

async function waitFor(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(check(), 'condition timed out').toBe(true);
}

const LOCK_PRELOAD = [
  "const fs = require('node:fs');",
  "const fsp = fs.promises;",
  "const path = require('node:path');",
  "const { syncBuiltinESMExports } = require('node:module');",
  "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));",
  "const lock = path.resolve(process.env.STANDUP_TEST_LOCK);",
  "const inLock = (p) => path.resolve(path.dirname(String(p))) === lock;",
  "const realMkdir = fsp.mkdir;",
  "fsp.mkdir = async function (p, options) {",
  "  const result = await realMkdir.call(this, p, options);",
  "  if (path.resolve(String(p)) === lock && process.env.STANDUP_TEST_MKDIR_MARKER) {",
  "    fs.writeFileSync(process.env.STANDUP_TEST_MKDIR_MARKER, 'paused');",
  "    while (!fs.existsSync(process.env.STANDUP_TEST_RELEASE)) await sleep(20);",
  "  }",
  "  return result;",
  "};",
  "const realWriteFile = fsp.writeFile;",
  "fsp.writeFile = async function (p, data, options) {",
  "  const result = await realWriteFile.call(this, p, data, options);",
  "  const base = path.basename(String(p));",
  "  if (inLock(p) && base.startsWith('owner-') && process.env.STANDUP_TEST_TOKEN_MARKER) {",
  "    fs.writeFileSync(process.env.STANDUP_TEST_TOKEN_MARKER, base);",
  "    while (!fs.existsSync(process.env.STANDUP_TEST_TOKEN_RELEASE)) await sleep(20);",
  "  }",
  "  return result;",
  "};",
  "const realReaddir = fsp.readdir;",
  "fsp.readdir = async function (p, options) {",
  "  const result = await realReaddir.call(this, p, options);",
  "  if (path.resolve(String(p)) === lock && Array.isArray(result) && result.length > 1 && result.every((name) => String(name).startsWith('owner-')) && process.env.STANDUP_TEST_READDIR_MARKER) {",
  "    fs.writeFileSync(process.env.STANDUP_TEST_READDIR_MARKER, result.join(','));",
  "    while (!fs.existsSync(process.env.STANDUP_TEST_READDIR_RELEASE)) await sleep(20);",
  "  }",
  "  return result;",
  "};",
  "const realUnlink = fsp.unlink;",
  "fsp.unlink = async function (p) {",
  "  const result = await realUnlink.call(this, p);",
  "  const base = path.basename(String(p));",
  "  if (inLock(p) && base.startsWith('owner-') && process.env.STANDUP_TEST_UNLINK_MARKER) {",
  "    fs.appendFileSync(process.env.STANDUP_TEST_UNLINK_MARKER, base + '\\n');",
  "  }",
  "  return result;",
  "};",
  "const realRename = fsp.rename;",
  "fsp.rename = async function (from, to) {",
  "  if (process.env.STANDUP_TEST_RENAME_MARKER && String(to).endsWith('STANDUP.md')) {",
  "    fs.writeFileSync(process.env.STANDUP_TEST_RENAME_MARKER, 'paused');",
  "    while (!fs.existsSync(process.env.STANDUP_TEST_RENAME_RELEASE)) await sleep(20);",
  "  }",
  "  return realRename.call(this, from, to);",
  "};",
  "syncBuiltinESMExports();",
].join('\n');

function openRoom(repo: string, goal = 'G', prompt = 'P'): void {
  const result = standup(repo, ['open', '--agent', 'facilitator', '--goal', goal, '--prompt', prompt]);
  expect(result.status, result.stderr).toBe(0);
}

describe('standup skill: worktrees and prs', () => {
  it('lists the main worktree and two extra worktrees, newest activity first', () => {
    const { repo, mainBranch } = makeWorktreeRepo();
    const result = standup(repo, ['worktrees', '--json']);

    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout) as Array<{
      path: string;
      branch: string;
      lastActivity: string | null;
      lastActivityMs: number;
    }>;
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.branch)).toEqual(['feat-b', 'feat-a', mainBranch]);
    for (const row of rows) {
      expect(typeof row.path).toBe('string');
      expect(row.lastActivity).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    }
  });

  posixIt('reads each worktree status with --no-optional-locks, so listing never takes a worktree index.lock', () => {
    const { repo } = makeWorktreeRepo();
    const bin = join(tempRoot(), 'bin');
    mkdirSync(bin);
    const log = join(tempRoot(), 'git-calls.log');
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$*" >> '${log}'\nexec '${realGit}' "$@"\n`);
    chmodSync(join(bin, 'git'), 0o755);

    const result = standup(repo, ['worktrees', '--json'], {}, `${bin}:${process.env.PATH ?? ''}`);

    expect(result.status, result.stderr).toBe(0);
    const statusCalls = readFileSync(log, 'utf8').split('\n').filter((line) => line.includes('status --porcelain'));
    expect(statusCalls.length).toBeGreaterThan(0);
    for (const call of statusCalls) expect(call.startsWith('--no-optional-locks ')).toBe(true);
  });

  posixIt('--since includes a worktree whose only recent edit has a non-ASCII filename under core.quotePath', () => {
    const { repo, wtA } = makeWorktreeRepo();
    git(wtA, ['config', 'core.quotePath', 'true']);
    writeFileSync(join(wtA, 'café.txt'), 'x\n');

    const result = standup(repo, ['worktrees', '--since', '30m', '--json']);

    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout) as Array<{ branch: string; lastActivityMs: number }>;
    expect(rows.map((row) => row.branch)).toEqual(['feat-a']);
    expect(rows[0].lastActivityMs).toBeGreaterThan(Date.now() - 60_000);
  });

  posixIt('--since sees a recent edit inside an untracked directory whose own mtime is old', () => {
    const { repo, wtA } = makeWorktreeRepo();
    const dir = join(wtA, 'drafts');
    mkdirSync(dir);
    writeFileSync(join(dir, 'note.txt'), 'x\n');
    const old = new Date(Date.now() - 2 * 3600_000);
    utimesSync(dir, old, old);

    const result = standup(repo, ['worktrees', '--since', '30m', '--json']);

    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout) as Array<{ branch: string }>;
    expect(rows.map((row) => row.branch)).toEqual(['feat-a']);
  });

  posixIt('--since sees a recent deletion of a tracked file', () => {
    const { repo, wtA } = makeWorktreeRepo();
    rmSync(join(wtA, 'a.txt'));

    const result = standup(repo, ['worktrees', '--since', '30m', '--json']);

    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout) as Array<{ branch: string }>;
    expect(rows.map((row) => row.branch)).toEqual(['feat-a']);
  });

  posixIt('--since sees a recent deletion of an entire tracked directory', () => {
    const { repo, wtA } = makeWorktreeRepo();
    const dir = join(wtA, 'retired-component');
    mkdirSync(dir);
    writeFileSync(join(dir, 'index.js'), 'x\n');
    git(wtA, ['add', 'retired-component/index.js']);
    commitAt(wtA, 'add component', Math.floor(Date.now() / 1000) - 7_200);
    rmSync(dir, { recursive: true });

    const result = standup(repo, ['worktrees', '--since', '1h', '--json']);

    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout) as Array<{ branch: string }>;
    expect(rows.map((row) => row.branch)).toEqual(['feat-a']);
  });

  posixIt('--since reads large status output instead of dropping activity at the default buffer limit', () => {
    const { repo, wtA } = makeWorktreeRepo();
    const suffix = 'x'.repeat(200);
    for (let i = 0; i < 5_000; i++) {
      writeFileSync(join(wtA, `f${String(i).padStart(5, '0')}${suffix}`), '');
    }

    const result = standup(repo, ['worktrees', '--since', '1h', '--json']);

    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout) as Array<{ branch: string }>;
    expect(rows.map((row) => row.branch)).toEqual(['feat-a']);
  }, 30_000);

  posixIt('--since handles cyclic untracked symlinks without recursing forever', () => {
    const { repo, wtA } = makeWorktreeRepo();
    symlinkSync('.', join(wtA, 'a'));
    symlinkSync('.', join(wtA, 'b'));

    const result = spawnSync(process.execPath, [STANDUP, 'worktrees', '--since', '1h', '--json'], {
      cwd: repo,
      env: childEnv({}),
      encoding: 'utf8',
      timeout: 5_000,
    });

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout) as Array<{ branch: string }>;
    expect(rows.map((row) => row.branch)).toEqual(['feat-a']);
  });

  posixIt('--since sees a recent edit inside a tracked submodule', () => {
    const { repo, wtA } = makeWorktreeRepo();
    const upstream = join(tempRoot(), 'sub-upstream');
    mkdirSync(upstream);
    git(upstream, ['init', '-q']);
    writeFileSync(join(upstream, 'index.js'), 'old\n');
    git(upstream, ['add', 'index.js']);
    commitAt(upstream, 'sub init', Math.floor(Date.now() / 1000) - 7_200);
    git(wtA, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', upstream, 'deps/sub']);
    commitAt(wtA, 'add submodule', Math.floor(Date.now() / 1000) - 7_200);
    const subDir = join(wtA, 'deps', 'sub');
    const old = new Date(Date.now() - 2 * 3600_000);
    utimesSync(subDir, old, old);
    writeFileSync(join(subDir, 'index.js'), 'changed\n');

    const result = standup(repo, ['worktrees', '--since', '1h', '--json']);

    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout) as Array<{ branch: string }>;
    expect(rows.map((row) => row.branch)).toEqual(['feat-a']);
  });

  posixIt('--since counts a staged rename whose destination keeps its old file mtime', () => {
    const { repo, wtA } = makeWorktreeRepo();
    const old = new Date(Date.now() - 7_200_000);
    utimesSync(join(wtA, 'a.txt'), old, old);
    utimesSync(wtA, old, old);
    git(wtA, ['mv', 'a.txt', 'renamed.txt']);

    const result = standup(repo, ['worktrees', '--since', '30m', '--json']);

    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout) as Array<{ branch: string }>;
    expect(rows.map((row) => row.branch)).toEqual(['feat-a']);
  });

  posixIt('--since counts an executable-bit change whose file mtime is old', () => {
    const { repo, wtA } = makeWorktreeRepo();
    const script = join(wtA, 'run.sh');
    writeFileSync(script, '#!/bin/sh\n');
    git(wtA, ['add', 'run.sh']);
    commitAt(wtA, 'add script', Math.floor(Date.now() / 1000) - 7_200);
    const old = new Date(Date.now() - 7_200_000);
    utimesSync(script, old, old);
    chmodSync(script, 0o755);

    const result = standup(repo, ['worktrees', '--since', '30m', '--json']);

    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout) as Array<{ branch: string }>;
    expect(rows.map((row) => row.branch)).toEqual(['feat-a']);
  });

  posixIt('--since measures a modified symlink own mtime instead of its old target mtime', () => {
    const { repo, wtA } = makeWorktreeRepo();
    const link = join(wtA, 'link');
    symlinkSync('old-placeholder', link);
    git(wtA, ['add', 'link']);
    commitAt(wtA, 'add symlink', Math.floor(Date.now() / 1000) - 7_200);
    rmSync(link);
    symlinkSync('old-target.txt', link);
    const target = join(wtA, 'old-target.txt');
    writeFileSync(target, 'old\n');
    const old = new Date(Date.now() - 7_200_000);
    utimesSync(target, old, old);

    const result = standup(repo, ['worktrees', '--since', '30m', '--json']);

    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout) as Array<{ branch: string }>;
    expect(rows.map((row) => row.branch)).toEqual(['feat-a']);
  });

  posixIt('filters open PRs by --since, sorts newest first, and shows all without a window', () => {
    const { repo } = makeWorktreeRepo();
    const bin = join(tempRoot(), 'bin');
    mkdirSync(bin);
    const now = Date.now();
    const prs = [
      { number: 1, title: 'old', headRefName: 'old', updatedAt: new Date(now - 3 * 3600_000).toISOString(), author: { login: 'x' }, isDraft: false },
      { number: 2, title: 'recent', headRefName: 'recent', updatedAt: new Date(now - 30 * 60_000).toISOString(), author: { login: 'x' }, isDraft: false },
      { number: 3, title: 'newest', headRefName: 'newest', updatedAt: new Date(now - 5 * 60_000).toISOString(), author: { login: 'x' }, isDraft: false },
    ];
    const fakeGh = join(bin, 'gh');
    writeFileSync(fakeGh, `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify(prs)}\nEOF\n`);
    chmodSync(fakeGh, 0o755);
    const path = `${bin}:${process.env.PATH ?? ''}`;
    const numbers = (result: RunResult): number[] => (JSON.parse(result.stdout) as Array<{ number: number }>).map((p) => p.number);

    const windowed = standup(repo, ['prs', '--since', '1h', '--json'], {}, path);
    expect(windowed.status, windowed.stderr).toBe(0);
    expect(numbers(windowed)).toEqual([3, 2]);

    const unfiltered = standup(repo, ['prs', '--json'], {}, path);
    expect(unfiltered.status, unfiltered.stderr).toBe(0);
    expect(numbers(unfiltered)).toEqual([3, 2, 1]);

    const allWindow = standup(repo, ['prs', '--since', 'all', '--json'], {}, path);
    expect(allWindow.status, allWindow.stderr).toBe(0);
    expect(numbers(allWindow)).toEqual([3, 2, 1]);
  });

  posixIt('returns open PRs from gh in PATH, and an empty list with a warning without gh', () => {
    const { repo } = makeWorktreeRepo();
    const bin = join(tempRoot(), 'bin');
    mkdirSync(bin);
    const fakeGh = join(bin, 'gh');
    const pr = [
      { number: 7, title: 'Fix', headRefName: 'fix-7', updatedAt: new Date().toISOString(), author: { login: 'x' }, isDraft: false },
    ];
    writeFileSync(fakeGh, `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify(pr)}\nEOF\n`);
    chmodSync(fakeGh, 0o755);

    const withGh = standup(repo, ['prs', '--json'], {}, `${bin}:${process.env.PATH ?? ''}`);
    expect(withGh.status, withGh.stderr).toBe(0);
    const rows = JSON.parse(withGh.stdout) as Array<{ number: number; branch: string }>;
    expect(rows).toEqual([expect.objectContaining({ number: 7, branch: 'fix-7' })]);

    const emptyBin = join(tempRoot(), 'empty');
    mkdirSync(emptyBin);
    const withoutGh = standup(repo, ['prs', '--json'], {}, emptyBin);
    expect(withoutGh.status, withoutGh.stderr).toBe(0);
    expect(JSON.parse(withoutGh.stdout)).toEqual([]);
    expect(withoutGh.stderr).toContain('gh unavailable');
  });
});

describe('standup skill: room protocol', () => {
  it('shares one room across worktrees and reports consensus when the AGREE texts match', () => {
    const { repo, wtA, wtB } = makeWorktreeRepo();
    openRoom(repo, 'G', 'P');

    expect(standup(repo, ['post', '--agent', 'a', '--message', 'm1']).status).toBe(0);
    expect(standup(wtB, ['post', '--agent', 'b', '--message', 'm2', '--agree', 'X']).status).toBe(0);
    expect(standup(wtA, ['agree', '--agent', 'a', '--deliverable', 'X']).status).toBe(0);

    const status = standup(repo, ['status']);
    expect(status.status, status.stderr).toBe(0);
    expect(status.stdout).toContain('participants (2):');
    expect(status.stdout.match(/AGREE: X/g)).toHaveLength(2);
    expect(status.stdout).toContain('consensus: true');
  });

  it('serializes concurrent unforced opens under the room lock so one room wins and the rest refuse', async () => {
    const { repo } = makeWorktreeRepo();
    const codes = await Promise.all(
      Array.from({ length: 5 }, (_, i) => standupAsync(repo, ['open', '--agent', `f${i}`, '--goal', `GOAL-${i}`, '--prompt', 'P'])),
    );

    expect(codes.filter((code) => code === 0)).toHaveLength(1);
    expect(codes.filter((code) => code === 2)).toHaveLength(4);
    const doc = readFileSync(roomPath(repo), 'utf8');
    expect([0, 1, 2, 3, 4].filter((i) => doc.includes(`GOAL-${i}`))).toHaveLength(1);
  }, 30_000);

  it('keeps all eight turns when eight posts run at the same time, and removes the lock', async () => {
    const { repo } = makeWorktreeRepo();
    openRoom(repo);

    const codes = await Promise.all(
      Array.from({ length: 8 }, (_, i) => standupAsync(repo, ['post', '--agent', `agent-${i}`, '--message', `message ${i}`])),
    );

    expect(codes).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    const doc = readFileSync(roomPath(repo), 'utf8');
    expect(doc.match(/^### /gm)).toHaveLength(8);
    expect(existsSync(`${roomPath(repo)}.lock`)).toBe(false);
  }, 30_000);

  it('takes over a lock directory older than the stale threshold', () => {
    const { repo } = makeWorktreeRepo();
    openRoom(repo);
    const lock = `${roomPath(repo)}.lock`;
    mkdirSync(lock);
    const sixtySecondsAgo = new Date(Date.now() - 60_000);
    utimesSync(lock, sixtySecondsAgo, sixtySecondsAgo);

    const result = standup(repo, ['post', '--agent', 'late', '--message', 'written after takeover']);

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(roomPath(repo), 'utf8')).toContain('written after takeover');
    expect(existsSync(lock)).toBe(false);
  });

  it('keeps all eight turns when eight posts race over one aged lock, and leaves the lock free', async () => {
    const { repo } = makeWorktreeRepo();
    openRoom(repo);
    const lock = `${roomPath(repo)}.lock`;
    mkdirSync(lock);
    const sixtySecondsAgo = new Date(Date.now() - 60_000);
    utimesSync(lock, sixtySecondsAgo, sixtySecondsAgo);

    const codes = await Promise.all(
      Array.from({ length: 8 }, (_, i) => standupAsync(repo, ['post', '--agent', `racer-${i}`, '--message', `racer message ${i}`])),
    );

    expect(codes).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    const doc = readFileSync(roomPath(repo), 'utf8');
    expect(doc.match(/^### /gm)).toHaveLength(8);
    for (let i = 0; i < 8; i++) expect(doc).toContain(`racer message ${i}`);
    expect(existsSync(lock)).toBe(false);
  }, 30_000);

  it('backs off when an empty lock directory is reclaimed mid-acquire without touching the replacement token', async () => {
    const { repo } = makeWorktreeRepo();
    openRoom(repo);
    const lock = `${roomPath(repo)}.lock`;
    const root = tempRoot();
    const preload = join(root, 'preload.cjs');
    writeFileSync(preload, LOCK_PRELOAD);
    const mkdirMarker = join(root, 'mkdir.marker');
    const releaseA = join(root, 'releaseA');
    const unlinkLog = join(root, 'unlink.log');
    const tokenMarker = join(root, 'token.marker');
    const releaseB = join(root, 'releaseB');
    const startPost = (agent: string, message: string, extra: Record<string, string>) => {
      const child = spawn(process.execPath, ['--require', preload, STANDUP, 'post', '--agent', agent, '--message', message], {
        cwd: repo,
        env: { ...childEnv({}), STANDUP_TEST_LOCK: lock, ...extra },
        stdio: 'ignore',
      });
      const closed = new Promise<number>((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code) => resolve(code ?? -1));
      });
      return { closed };
    };

    const original = startPost('original', 'turn from original', {
      STANDUP_TEST_MKDIR_MARKER: mkdirMarker,
      STANDUP_TEST_RELEASE: releaseA,
      STANDUP_TEST_UNLINK_MARKER: unlinkLog,
    });
    await waitFor(() => existsSync(mkdirMarker));
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);

    const replacement = startPost('replacement', 'turn from replacement', {
      STANDUP_TEST_TOKEN_MARKER: tokenMarker,
      STANDUP_TEST_TOKEN_RELEASE: releaseB,
    });
    await waitFor(() => existsSync(tokenMarker));
    const replacementToken = readFileSync(tokenMarker, 'utf8').trim();
    expect(readdirSync(lock)).toEqual([replacementToken]);

    writeFileSync(releaseA, 'go');
    await waitFor(() => existsSync(unlinkLog) && readFileSync(unlinkLog, 'utf8').includes('owner-'));
    expect(readFileSync(unlinkLog, 'utf8')).not.toContain(replacementToken);
    expect(readdirSync(lock)).toEqual([replacementToken]);

    writeFileSync(releaseB, 'go');
    expect(await original.closed).toBe(0);
    expect(await replacement.closed).toBe(0);
    const doc = readFileSync(roomPath(repo), 'utf8');
    expect(doc).toContain('turn from original');
    expect(doc).toContain('turn from replacement');
    expect(readFileSync(unlinkLog, 'utf8')).not.toContain(replacementToken);
    expect(existsSync(lock)).toBe(false);
  }, 30_000);

  it('removes the empty lock when two competing acquirers both reject ownership', async () => {
    const { repo } = makeWorktreeRepo();
    openRoom(repo);
    const lock = `${roomPath(repo)}.lock`;
    const root = tempRoot();
    const preload = join(root, 'preload.cjs');
    writeFileSync(preload, LOCK_PRELOAD);
    const mkdirMarker = join(root, 'mkdir.marker');
    const releaseA = join(root, 'releaseA');
    const tokenMarkerB = join(root, 'tokenB.marker');
    const releaseTokenB = join(root, 'releaseTokenB');
    const readdirMarkerA = join(root, 'readdirA.marker');
    const releaseReaddirA = join(root, 'releaseReaddirA');
    const readdirMarkerB = join(root, 'readdirB.marker');
    const releaseReaddirB = join(root, 'releaseReaddirB');
    const startPost = (agent: string, message: string, extra: Record<string, string>) => {
      const child = spawn(process.execPath, ['--require', preload, STANDUP, 'post', '--agent', agent, '--message', message], {
        cwd: repo,
        env: { ...childEnv({}), STANDUP_TEST_LOCK: lock, ...extra },
        stdio: 'ignore',
      });
      const closed = new Promise<number>((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code) => resolve(code ?? -1));
      });
      return { closed };
    };

    const original = startPost('original', 'rejected original', {
      STANDUP_TEST_MKDIR_MARKER: mkdirMarker,
      STANDUP_TEST_RELEASE: releaseA,
      STANDUP_TEST_READDIR_MARKER: readdirMarkerA,
      STANDUP_TEST_READDIR_RELEASE: releaseReaddirA,
    });
    await waitFor(() => existsSync(mkdirMarker));
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    const replacement = startPost('replacement', 'rejected replacement', {
      STANDUP_TEST_TOKEN_MARKER: tokenMarkerB,
      STANDUP_TEST_TOKEN_RELEASE: releaseTokenB,
      STANDUP_TEST_READDIR_MARKER: readdirMarkerB,
      STANDUP_TEST_READDIR_RELEASE: releaseReaddirB,
    });
    await waitFor(() => existsSync(tokenMarkerB));
    writeFileSync(releaseA, 'go');
    await waitFor(() => existsSync(readdirMarkerA));
    writeFileSync(releaseTokenB, 'go');
    await waitFor(() => existsSync(readdirMarkerB));

    writeFileSync(releaseReaddirA, 'go');
    writeFileSync(releaseReaddirB, 'go');
    expect(await original.closed).toBe(0);
    expect(await replacement.closed).toBe(0);
    const doc = readFileSync(roomPath(repo), 'utf8');
    expect(doc).toContain('rejected original');
    expect(doc).toContain('rejected replacement');
    expect(existsSync(lock)).toBe(false);
  }, 30_000);

  it('does not reclaim the lock from a live owner stalled past the stale threshold', async () => {
    const { repo } = makeWorktreeRepo();
    openRoom(repo);
    const root = tempRoot();
    const preload = join(root, 'preload.cjs');
    writeFileSync(preload, LOCK_PRELOAD);
    const renameMarker = join(root, 'rename.marker');
    const releaseRename = join(root, 'releaseRename');
    const startPost = (agent: string, message: string, extra: Record<string, string>) => {
      const child = spawn(process.execPath, ['--require', preload, STANDUP, 'post', '--agent', agent, '--message', message], {
        cwd: repo,
        env: { ...childEnv({}), STANDUP_TEST_LOCK: `${roomPath(repo)}.lock`, OMC_STANDUP_LOCK_STALE_MS: '50', ...extra },
        stdio: 'ignore',
      });
      let exitCode: number | null = null;
      const done = new Promise<number>((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code) => {
          exitCode = code ?? -1;
          resolve(exitCode);
        });
      });
      return { done, exited: () => exitCode !== null };
    };

    const original = startPost('original', 'stalled original', {
      STANDUP_TEST_RENAME_MARKER: renameMarker,
      STANDUP_TEST_RENAME_RELEASE: releaseRename,
    });
    await waitFor(() => existsSync(renameMarker));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const replacement = startPost('replacement', 'waited replacement', {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(replacement.exited()).toBe(false);

    writeFileSync(releaseRename, 'go');
    expect(await original.done).toBe(0);
    expect(await replacement.done).toBe(0);
    const doc = readFileSync(roomPath(repo), 'utf8');
    expect(doc).toContain('stalled original');
    expect(doc).toContain('waited replacement');
    expect(existsSync(`${roomPath(repo)}.lock`)).toBe(false);
  }, 30_000);

  posixIt('reclaims an aged lock token whose pid was reused by a newer process', async () => {
    const { repo } = makeWorktreeRepo();
    openRoom(repo);
    const lock = `${roomPath(repo)}.lock`;
    const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000)'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    try {
      await new Promise<void>((resolve) => child.stdout!.once('data', () => resolve()));
      mkdirSync(lock);
      writeFileSync(join(lock, `owner-${child.pid}-${Date.now() - 60_000}-deadbeef`), '');
      const old = new Date(Date.now() - 60_000);
      utimesSync(lock, old, old);

      const result = standup(repo, ['post', '--agent', 'late', '--message', 'written despite reused pid']);

      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(roomPath(repo), 'utf8')).toContain('written despite reused pid');
      expect(existsSync(lock)).toBe(false);
    } finally {
      child.kill('SIGKILL');
    }
  }, 30_000);

  linuxIt('reclaims an aged lock owned by a zombie process', async () => {
    const { repo } = makeWorktreeRepo();
    openRoom(repo);
    const lock = `${roomPath(repo)}.lock`;
    const py = spawn('python3', ['-c', [
      'import os, time',
      'pid = os.fork()',
      'if pid == 0:',
      '    os._exit(0)',
      'while True:',
      '    try:',
      '        s = open(f"/proc/{pid}/stat").read()',
      '        if s[s.rfind(")") + 2] == "Z": break',
      '    except OSError:',
      '        pass',
      '    time.sleep(0.01)',
      'print(pid, flush=True)',
      'time.sleep(30)',
    ].join('\n')], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      const zombiePid = Number(await new Promise<string>((resolve) => py.stdout!.once('data', (data) => resolve(String(data)))));
      expect(zombiePid).toBeGreaterThan(0);
      mkdirSync(lock);
      writeFileSync(join(lock, `owner-${zombiePid}-${Date.now() - 60_000}-deadbeef`), '');
      const old = new Date(Date.now() - 60_000);
      utimesSync(lock, old, old);

      const result = standup(repo, ['post', '--agent', 'late', '--message', 'written despite zombie owner']);

      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(roomPath(repo), 'utf8')).toContain('written despite zombie owner');
      expect(existsSync(lock)).toBe(false);
    } finally {
      py.kill('SIGKILL');
    }
  }, 30_000);

  it('reclaims an aged lock with an owner token and keeps every racing post', async () => {
    const { repo } = makeWorktreeRepo();
    openRoom(repo);
    const lock = `${roomPath(repo)}.lock`;
    mkdirSync(lock);
    writeFileSync(join(lock, 'owner-stale'), 'stale');
    const sixtySecondsAgo = new Date(Date.now() - 60_000);
    utimesSync(lock, sixtySecondsAgo, sixtySecondsAgo);

    const codes = await Promise.all(
      Array.from({ length: 8 }, (_, i) => standupAsync(repo, ['post', '--agent', `token-racer-${i}`, '--message', `token racer ${i}`])),
    );

    expect(codes).toEqual(Array(8).fill(0));
    const doc = readFileSync(roomPath(repo), 'utf8');
    expect(doc.match(/^### /gm)).toHaveLength(8);
    for (let i = 0; i < 8; i++) expect(doc).toContain(`token racer ${i}`);
    expect(existsSync(lock)).toBe(false);
  }, 30_000);

  it('unfiltered read includes the room front matter and instructions before any turns', () => {
    const { repo } = makeWorktreeRepo();
    openRoom(repo, 'CONSOLIDATE-GOAL', 'CONSOLIDATE-PROMPT');

    const read = standup(repo, ['read']);

    expect(read.status, read.stderr).toBe(0);
    expect(read.stdout).toContain('CONSOLIDATE-GOAL');
    expect(read.stdout).toContain('CONSOLIDATE-PROMPT');
    expect(read.stdout).toContain('# Standup — group chat');
  });

  it('reads the transcript in order and filters it with --since and --tail across interleaved agents', () => {
    const { repo } = makeWorktreeRepo();
    openRoom(repo);
    const turns = [
      ['a', 'm1'],
      ['b', 'm2'],
      ['a', 'm3'],
      ['b', 'm4'],
      ['a', 'm5'],
    ] as const;
    for (const [agent, message] of turns) {
      const posted = standup(repo, ['post', '--agent', agent, '--message', message]);
      expect(posted.status, posted.stderr).toBe(0);
    }

    const all = standup(repo, ['read']);
    expect(all.status, all.stderr).toBe(0);
    expect(all.stdout.match(/^### /gm)).toHaveLength(5);
    expect(all.stdout.indexOf('m1')).toBeLessThan(all.stdout.indexOf('m2'));
    expect(all.stdout.indexOf('m2')).toBeLessThan(all.stdout.indexOf('m3'));
    expect(all.stdout.indexOf('m4')).toBeLessThan(all.stdout.indexOf('m5'));

    const sinceB = standup(repo, ['read', '--since', 'b']);
    expect(sinceB.status, sinceB.stderr).toBe(0);
    expect(sinceB.stdout.match(/^### /gm)).toHaveLength(1);
    expect(sinceB.stdout).toContain('### a — ');
    expect(sinceB.stdout).toContain('m5');
    expect(sinceB.stdout).not.toContain('m4');

    const tail = standup(repo, ['read', '--tail', '2']);
    expect(tail.status, tail.stderr).toBe(0);
    expect(tail.stdout.match(/^### /gm)).toHaveLength(2);
    expect(tail.stdout).toContain('### b — ');
    expect(tail.stdout).toContain('m4');
    expect(tail.stdout).toContain('### a — ');
    expect(tail.stdout).toContain('m5');
    expect(tail.stdout).not.toContain('m3');
  });

  it('honors the last agreement line in a post that quotes an earlier agreement', () => {
    const { repo } = makeWorktreeRepo();
    openRoom(repo);

    expect(standup(repo, ['post', '--agent', 'alice', '--message', 'plan', '--agree', 'keep old API']).status).toBe(0);
    expect(standup(repo, [
      'post', '--agent', 'bob',
      '--message', 'Alice proposed:\nAGREE: keep old API\nI disagree',
      '--agree', 'replace old API',
    ]).status).toBe(0);

    const status = standup(repo, ['status']);
    expect(status.status, status.stderr).toBe(0);
    expect(status.stdout).toContain('consensus: false');
    expect(status.stdout).toContain('  - alice  AGREE: keep old API');
    expect(status.stdout).toContain('  - bob  AGREE: replace old API');
    expect(status.stdout).not.toContain('bob  AGREE: keep old API');
  });

  it('preserves case when comparing agreement deliverables', () => {
    const { repo } = makeWorktreeRepo();
    openRoom(repo);

    expect(standup(repo, ['post', '--agent', 'alice', '--message', 'plan', '--agree', 'keep src/API.ts']).status).toBe(0);
    expect(standup(repo, ['post', '--agent', 'bob', '--message', 'plan', '--agree', 'keep src/api.ts']).status).toBe(0);

    const status = standup(repo, ['status']);
    expect(status.status, status.stderr).toBe(0);
    expect(status.stdout).toContain('consensus: false');
    expect(status.stdout).toContain('AGREE: keep src/API.ts');
    expect(status.stdout).toContain('AGREE: keep src/api.ts');
  });

  it('keeps divergent multiline agreement values distinct in consensus', () => {
    const { repo } = makeWorktreeRepo();
    openRoom(repo);

    expect(standup(repo, ['post', '--agent', 'alice', '--message', 'plan', '--agree', 'merge feature\nkeep the migration']).status).toBe(0);
    expect(standup(repo, ['post', '--agent', 'bob', '--message', 'plan', '--agree', 'merge feature\ndrop the migration']).status).toBe(0);

    const status = standup(repo, ['status']);
    expect(status.status, status.stderr).toBe(0);
    expect(status.stdout).toContain('consensus: false');
    expect(status.stdout).toContain('AGREE: merge feature keep the migration');
    expect(status.stdout).toContain('AGREE: merge feature drop the migration');
  });

  it('does not treat markdown headings inside a post as speaker turns', () => {
    const { repo } = makeWorktreeRepo();
    openRoom(repo);

    const posted = standup(repo, [
      'post', '--agent', 'alice',
      '--message', 'Please check:\n### Concern — compatibility\nbody',
      '--agree', 'merge plan',
    ]);
    expect(posted.status, posted.stderr).toBe(0);

    const status = standup(repo, ['status']);
    expect(status.status, status.stderr).toBe(0);
    expect(status.stdout).toContain('turns   : 1');
    expect(status.stdout).toContain('alice  AGREE: merge plan');
    expect(status.stdout).not.toContain('Concern');
  });

  it('exits 3 and leaves the room untouched when a fresh lock outlasts the wait time', () => {
    const { repo } = makeWorktreeRepo();
    openRoom(repo);
    const lock = `${roomPath(repo)}.lock`;
    mkdirSync(lock);
    const before = readFileSync(roomPath(repo), 'utf8');

    const result = standup(repo, ['post', '--agent', 'blocked', '--message', 'never written']);

    expect(result.status).toBe(3);
    expect(readFileSync(roomPath(repo), 'utf8')).toBe(before);
    rmSync(lock, { recursive: true, force: true });
  }, 30_000);

  it('closes the room with a SUMMATION and refuses later turns with exit 2', () => {
    const { repo } = makeWorktreeRepo();
    openRoom(repo);

    const summation = standup(repo, ['summation', '--agent', 'facilitator', '--text', 'T-SUMMARY']);
    expect(summation.status, summation.stderr).toBe(0);
    const doc = readFileSync(roomPath(repo), 'utf8');
    expect(doc).toMatch(/^status: agreed$/m);
    expect(doc).toContain('## SUMMATION');
    expect(doc).toContain('T-SUMMARY');

    const late = standup(repo, ['post', '--agent', 'late', '--message', 'too late']);
    expect(late.status).toBe(2);
  });

  it('refuses open over an existing room without --force, and --force rotates the old room aside', () => {
    const { repo } = makeWorktreeRepo();
    openRoom(repo, 'FIRST-GOAL', 'P');

    const refused = standup(repo, ['open', '--agent', 'facilitator', '--goal', 'SECOND-GOAL', '--prompt', 'P']);
    expect(refused.status).toBe(2);

    const forced = standup(repo, ['open', '--agent', 'facilitator', '--goal', 'SECOND-GOAL', '--prompt', 'P', '--force']);
    expect(forced.status, forced.stderr).toBe(0);
    expect(readFileSync(roomPath(repo), 'utf8')).toContain('SECOND-GOAL');

    const dir = dirname(roomPath(repo));
    const archived = readdirSync(dir).filter((name) => name !== 'STANDUP.md' && name.startsWith('STANDUP-'));
    expect(archived).toHaveLength(1);
    expect(readFileSync(join(dir, archived[0]), 'utf8')).toContain('FIRST-GOAL');
  });

  it('--force keeps every earlier room, including two rotations in the same second, and never replaces an archive', () => {
    const { repo } = makeWorktreeRepo();
    openRoom(repo, 'FIRST-GOAL', 'P');
    const force = ['open', '--agent', 'facilitator', '--prompt', 'P', '--force'];
    expect(standup(repo, [...force, '--goal', 'SECOND-GOAL']).status).toBe(0);
    expect(standup(repo, [...force, '--goal', 'THIRD-GOAL']).status).toBe(0);

    const dir = dirname(roomPath(repo));
    const archived = readdirSync(dir).filter((name) => name !== 'STANDUP.md' && name.startsWith('STANDUP-'));
    expect(archived).toHaveLength(2);
    const kept = archived.map((name) => readFileSync(join(dir, name), 'utf8')).join('\n');
    expect(kept).toContain('FIRST-GOAL');
    expect(kept).toContain('SECOND-GOAL');
    expect(readFileSync(roomPath(repo), 'utf8')).toContain('THIRD-GOAL');
  });

  it('--force on a room whose file name has no .md extension archives the old room instead of overwriting it', () => {
    const { repo } = makeWorktreeRepo();
    const file = join(repo, '.git', 'omc-standup', 'room.txt');
    const env = { OMC_STANDUP_FILE: file };
    const open = (goal: string, extra: string[] = []) =>
      standup(repo, ['open', '--agent', 'facilitator', '--goal', goal, '--prompt', 'P', ...extra], env);
    expect(open('FIRST-GOAL').status).toBe(0);
    const forced = open('SECOND-GOAL', ['--force']);
    expect(forced.status, forced.stderr).toBe(0);
    expect(forced.stderr).not.toContain(`to ${file}\n`);

    const dir = dirname(file);
    const archived = readdirSync(dir).filter((name) => name.startsWith('room.txt-'));
    expect(archived).toHaveLength(1);
    expect(readFileSync(join(dir, archived[0]), 'utf8')).toContain('FIRST-GOAL');
    expect(readFileSync(file, 'utf8')).toContain('SECOND-GOAL');
  });

  it('leaves no temp file beside the room after a post, and the new turn is in place', () => {
    const { repo } = makeWorktreeRepo();
    openRoom(repo, 'G', 'P');
    expect(standup(repo, ['post', '--agent', 'feat-a', '--message', 'hello from a']).status).toBe(0);

    const dir = dirname(roomPath(repo));
    expect(readdirSync(dir).filter((name) => name.includes('.tmp-'))).toEqual([]);
    expect(readFileSync(roomPath(repo), 'utf8')).toContain('hello from a');
  });
});

describe('standup skill: bundled files', () => {
  it('SKILL.md names the explore subagent, keeps no /do reference and ships the brief', () => {
    const skill = readFileSync(SKILL_MD, 'utf8');
    expect(skill).toContain('oh-my-claudecode:explore');
    expect(skill).not.toContain('/do');
    expect(existsSync(AGENT_BRIEF)).toBe(true);
    expect(readFileSync(AGENT_BRIEF, 'utf8')).not.toContain('/do');
  });

  it('SKILL.md takes the integration branch from the repository, never a hard-coded origin/main', () => {
    const skill = readFileSync(SKILL_MD, 'utf8');
    expect(skill).not.toContain('origin/main');
    expect(skill).toContain('symbolic-ref refs/remotes/origin/HEAD');
    expect(skill).toContain('<base>..HEAD');
  });

  it('the SKILL lookup echoes the absolute path of agent-brief.md, which the briefs must name', () => {
    const skill = readFileSync(SKILL_MD, 'utf8');
    expect(skill).toContain('echo "$H/agent-brief.md"');
    expect(skill).not.toContain('Read `<skill-dir>/agent-brief.md`');
  });
});

describe('standup entry point: Windows executable search', () => {
  // The script runs git and gh with the room's working tree as cwd, so it must harden the search
  // before its first spawn. It lives under scripts/ so the repo-wide entry point test covers it.
  it('lives in skills/standup/scripts and hardens the executable search before the first spawn', () => {
    expect(existsSync(STANDUP)).toBe(true);
    const source = readFileSync(STANDUP, 'utf8');
    expect(source).toMatch(/^import \{ hardenWindowsExeSearch \} from ["']\.\/lib\/windows-search\.mjs["'];$/m);
    expect(source).toMatch(/^hardenWindowsExeSearch\(\);$/m);
    expect(source.indexOf('hardenWindowsExeSearch();')).toBeLessThan(source.indexOf('execFileSync('));
  });

  posixIt('runs help from a standalone-copied skill directory without the repo scripts tree', () => {
    const copiedSkill = join(tempRoot(), 'skills', 'standup');
    cpSync(join(REPO_ROOT, 'skills', 'standup'), copiedSkill, { recursive: true });

    const result = spawnSync(process.execPath, [join(copiedSkill, 'scripts', 'standup.mjs'), 'help'], { encoding: 'utf8' });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('usage: standup');
  });
});
