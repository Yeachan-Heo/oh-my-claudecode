import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetPass, PASS_FORMAT_VERSION, passKey, readPass, readRunPoint, writePass } from '../pass-store.js';
import { treeId } from '../tree-id.js';

const WINDOWS = process.platform === 'win32';
const HOUR_MS = 60 * 60 * 1000;
const KEY = 'a'.repeat(64);
const OTHER_KEY = 'b'.repeat(64);
const bases: string[] = [];
let state: string;

afterAll(() => {
  for (const base of bases) rmSync(base, { recursive: true, force: true });
});

beforeEach(() => {
  const base = mkdtempSync(join(tmpdir(), 'pass-store-'));
  bases.push(base);
  state = join(base, 'state', 'check-passes');
  vi.stubEnv('OMC_HOME', base);
  vi.stubEnv('OMC_CHECK_REUSE', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** The environment of a git call without variables that point git at another repository. */
function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  return env;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: cleanGitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

/** A repository with the same committed content wherever it is created; node_modules and dist are ignored. */
function makeRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  writeFileSync(join(dir, 'src.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, '.gitignore'), 'dist/\nnode_modules/\n.env*\n');
  git(dir, ['add', '-A']);
  git(dir, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']);
  return dir;
}

/** Commits every file of the repository, the new ones included. */
function commitAll(dir: string, message: string): void {
  git(dir, ['add', '-A']);
  git(dir, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
}

/** Adds a line to the .gitignore of the repository. */
function ignore(dir: string, pattern: string): void {
  appendFileSync(join(dir, '.gitignore'), `${pattern}\n`);
}

function workspace(): string {
  const base = mkdtempSync(join(tmpdir(), 'pass-repos-'));
  bases.push(base);
  return base;
}

function keyOf(dir: string, treeIdValue: string | null, argv: string[], cwd = dir, earlier?: string[]): string | null {
  return passKey({ root: dir, treeId: treeIdValue, argv, cwd, earlier });
}

/** The digest of the run inputs of `cwd` (lock files and `.env*` files), or null when they cannot be read. */
function stateOf(dir: string, cwd: string): string | null {
  return readRunPoint(dir, cwd)?.state ?? null;
}

/** A `go` program that answers `go version` with `text` and fails any other argument. */
function writeFakeGo(file: string, text: string): void {
  writeFileSync(file, `#!/bin/sh\n[ "$1" = version ] && echo "${text}" && exit 0\nexit 2\n`);
  chmodSync(file, 0o755);
}

describe('passKey', () => {
  it('is the same for two copies with the same content, and differs once an ignored dist/ appears in one of them', () => {
    const base = workspace();
    const first = makeRepo(join(base, 'first'));
    const second = makeRepo(join(base, 'second'));
    const firstTree = treeId(first);
    expect(firstTree).not.toBeNull();
    expect(treeId(second)).toBe(firstTree);

    const before = keyOf(first, firstTree, ['npm', 'run', 'typecheck']);
    expect(before).not.toBeNull();
    expect(keyOf(second, firstTree, ['npm', 'run', 'typecheck'])).toBe(before);

    mkdirSync(join(first, 'dist'));
    writeFileSync(join(first, 'dist', 'out.js'), 'x\n');
    expect(keyOf(first, firstTree, ['npm', 'run', 'typecheck'])).not.toBe(before);
    expect(keyOf(second, firstTree, ['npm', 'run', 'typecheck'])).toBe(before);
  });

  it('is different for two copies when the command is not npm or npx', () => {
    const base = workspace();
    const first = makeRepo(join(base, 'first'));
    const second = makeRepo(join(base, 'second'));
    const tree = treeId(first);
    const argv = [process.execPath, '--version'];

    const firstKey = keyOf(first, tree, argv);
    expect(firstKey).not.toBeNull();
    expect(keyOf(second, tree, argv)).not.toBe(firstKey);
  });

  it('gives no key when the program does not answer --version', () => {
    const dir = makeRepo(join(workspace(), 'repo'));

    expect(keyOf(dir, treeId(dir), ['omc-no-such-program-for-pass-store'])).toBeNull();
  });

  it('gives no key to a build command', () => {
    const dir = makeRepo(join(workspace(), 'repo'));
    const tree = treeId(dir);

    expect(keyOf(dir, tree, ['npm', 'run', 'build'])).toBeNull();
    expect(keyOf(dir, tree, ['npm', 'run-script', 'build', '--', '--watch'])).toBeNull();
  });

  it('gives no key without a tree id', () => {
    const dir = makeRepo(join(workspace(), 'repo'));

    expect(keyOf(dir, null, ['npm', 'run', 'test'])).toBeNull();
  });

  it('changes with the earlier commands of the run', () => {
    const dir = makeRepo(join(workspace(), 'repo'));
    const tree = treeId(dir);

    const plain = keyOf(dir, tree, ['npm', 'run', 'test']);
    const afterBuild = keyOf(dir, tree, ['npm', 'run', 'test'], dir, ['npm run build']);
    expect(plain).not.toBeNull();
    expect(afterBuild).not.toBeNull();
    expect(afterBuild).not.toBe(plain);
  });

  it('changes with the exact arguments and with the directory of the command', () => {
    const dir = makeRepo(join(workspace(), 'repo'));
    const web = join(dir, 'web');
    mkdirSync(web);
    const tree = treeId(dir);

    const plain = keyOf(dir, tree, ['npm', 'run', 'test']);
    expect(keyOf(dir, tree, ['npm', 'run', 'test', '--', '--run'])).not.toBe(plain);
    expect(keyOf(dir, tree, ['npm', 'run', 'test'], web)).not.toBe(plain);
  });

  it('changes with the node_modules lock file, which the key reads', () => {
    const dir = makeRepo(join(workspace(), 'repo'));
    const tree = treeId(dir);
    mkdirSync(join(dir, 'node_modules'));
    writeFileSync(join(dir, 'node_modules', '.package-lock.json'), '{"lockfileVersion":3}\n');
    const first = keyOf(dir, tree, ['npm', 'run', 'test']);

    writeFileSync(join(dir, 'node_modules', '.package-lock.json'), '{"lockfileVersion":4}\n');
    expect(keyOf(dir, tree, ['npm', 'run', 'test'])).not.toBe(first);
  });

  it('reads .env files by their contents, not by modification time', () => {
    const dir = makeRepo(join(workspace(), 'repo'));
    const tree = treeId(dir);
    const env = join(dir, '.env.local');
    const when = new Date('2026-12-30T10:00:00.000Z');
    const later = new Date('2026-12-31T10:00:00.000Z');

    writeFileSync(env, 'A=1\n');
    utimesSync(env, when, when);
    const first = keyOf(dir, tree, ['npm', 'run', 'test']);

    // The same contents at a later modification time: the same key.
    utimesSync(env, later, later);
    expect(keyOf(dir, tree, ['npm', 'run', 'test'])).toBe(first);

    // Other contents of the same size, at the same modification time: another key.
    writeFileSync(env, 'A=2\n');
    utimesSync(env, later, later);
    expect(keyOf(dir, tree, ['npm', 'run', 'test'])).not.toBe(first);
  });

  it('does not read the .env files under node_modules', () => {
    const dir = makeRepo(join(workspace(), 'repo'));
    const tree = treeId(dir);
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'pkg', '.env'), 'A=1\n');
    const first = keyOf(dir, tree, ['npm', 'run', 'test']);

    writeFileSync(join(dir, 'node_modules', 'pkg', '.env'), 'A=2\n');
    expect(keyOf(dir, tree, ['npm', 'run', 'test'])).toBe(first);
  });

  it('changes with an ignored .env file in a target folder that holds a tracked file', () => {
    const dir = makeRepo(join(workspace(), 'repo'));
    mkdirSync(join(dir, 'apps', 'target'), { recursive: true });
    writeFileSync(join(dir, 'apps', 'target', 'main.ts'), 'x\n');
    commitAll(dir, 'target');
    const tree = treeId(dir);
    const before = keyOf(dir, tree, ['npm', 'run', 'test']);

    writeFileSync(join(dir, 'apps', 'target', '.env'), 'A=1\n');
    const withEnv = keyOf(dir, tree, ['npm', 'run', 'test']);
    expect(withEnv).not.toBe(before);

    writeFileSync(join(dir, 'apps', 'target', '.env'), 'A=2\n');
    expect(keyOf(dir, tree, ['npm', 'run', 'test'])).not.toBe(withEnv);
  });

  it('does not read the .env files of a folder that git lists as ignored as a whole', () => {
    const dir = makeRepo(join(workspace(), 'repo'));
    ignore(dir, 'coverage/');
    mkdirSync(join(dir, 'apps', 'coverage'), { recursive: true });
    writeFileSync(join(dir, 'apps', 'coverage', '.env'), 'A=1\n');
    const tree = treeId(dir);
    const first = keyOf(dir, tree, ['npm', 'run', 'test']);

    writeFileSync(join(dir, 'apps', 'coverage', '.env'), 'A=2\n');
    expect(keyOf(dir, tree, ['npm', 'run', 'test'])).toBe(first);
  });

  it('reads the .env files of a folder that is ignored as a whole but has another name', () => {
    const dir = makeRepo(join(workspace(), 'repo'));
    ignore(dir, 'staging/');
    mkdirSync(join(dir, 'staging'), { recursive: true });
    writeFileSync(join(dir, 'staging', '.env'), 'A=1\n');
    const tree = treeId(dir);
    const first = keyOf(dir, tree, ['npm', 'run', 'test']);

    writeFileSync(join(dir, 'staging', '.env'), 'A=2\n');
    expect(keyOf(dir, tree, ['npm', 'run', 'test'])).not.toBe(first);
  });

  it.skipIf(WINDOWS)('a dangling .env link is a state of the run, not an error', () => {
    const dir = makeRepo(join(workspace(), 'repo'));
    const tree = treeId(dir);
    symlinkSync(join(dir, 'no-such-target'), join(dir, '.env.link'));

    expect(keyOf(dir, tree, ['npm', 'run', 'test'])).not.toBeNull();
    expect(stateOf(dir, dir)).not.toBeNull();
  });

  it('changes with an ignored .env file of another folder and with one of the root', () => {
    const dir = makeRepo(join(workspace(), 'repo'));
    const web = join(dir, 'packages', 'web');
    mkdirSync(web, { recursive: true });
    mkdirSync(join(dir, 'packages', 'api'), { recursive: true });
    const tree = treeId(dir);
    const before = keyOf(dir, tree, ['npm', 'run', 'test'], web);

    writeFileSync(join(dir, 'packages', 'api', '.env'), 'API=1\n');
    const withApi = keyOf(dir, tree, ['npm', 'run', 'test'], web);
    expect(withApi).not.toBe(before);

    writeFileSync(join(dir, 'packages', 'api', '.env'), 'API=22\n');
    expect(keyOf(dir, tree, ['npm', 'run', 'test'], web)).not.toBe(withApi);

    const withApiAgain = keyOf(dir, tree, ['npm', 'run', 'test'], web);
    writeFileSync(join(dir, '.env'), 'ROOT=1\n');
    expect(keyOf(dir, tree, ['npm', 'run', 'test'], web)).not.toBe(withApiAgain);
  });

  it('changes with an environment variable and not with a volatile one', () => {
    const dir = makeRepo(join(workspace(), 'repo'));
    const tree = treeId(dir);
    const first = keyOf(dir, tree, ['npm', 'run', 'test']);

    vi.stubEnv('PWD', '/somewhere/else');
    vi.stubEnv('OLDPWD', '/somewhere');
    vi.stubEnv('SHLVL', '7');
    vi.stubEnv('_', '/usr/bin/omc');
    vi.stubEnv('WINDOWID', '4194305');
    vi.stubEnv('TERM_SESSION_ID', 'w0t1p0:ABC');
    vi.stubEnv('XDG_SESSION_ID', '42');
    vi.stubEnv('TERM_PROGRAM', 'ghostty');
    expect(keyOf(dir, tree, ['npm', 'run', 'test'])).toBe(first);

    vi.stubEnv('OMC_PASS_TEST_FLAG', '1');
    expect(keyOf(dir, tree, ['npm', 'run', 'test'])).not.toBe(first);
  });

  it('changes with SESSION_DRIVER and RATE_LIMIT_WINDOW_MS, which a check can read', () => {
    const dir = makeRepo(join(workspace(), 'repo'));
    const tree = treeId(dir);
    const first = keyOf(dir, tree, ['npm', 'run', 'test']);

    vi.stubEnv('SESSION_DRIVER', 'file');
    const withSession = keyOf(dir, tree, ['npm', 'run', 'test']);
    expect(withSession).not.toBe(first);

    vi.stubEnv('RATE_LIMIT_WINDOW_MS', '60000');
    expect(keyOf(dir, tree, ['npm', 'run', 'test'])).not.toBe(withSession);
  });

  it('does not change with the session of a shell, a terminal or an agent', () => {
    const dir = makeRepo(join(workspace(), 'repo'));
    const tree = treeId(dir);
    const sessionNames = [
      'CLAUDE_CODE_SESSION_ID',
      'CLAUDE_SESSION_ID',
      'CLAUDECODE_SESSION_ID',
      'OMC_SESSION_ID',
      'ZELLIJ_SESSION_NAME',
      'ZELLIJ_PANE_ID',
      'GNOME_TERMINAL_SCREEN',
      'GNOME_TERMINAL_SERVICE',
      'KONSOLE_DBUS_SESSION',
      'KONSOLE_DBUS_WINDOW',
      'SHELL_SESSION_ID',
      'OMC_TEAM_WORKER_CWD',
      'OMC_WORKER_LAUNCH_ATTEMPT_ID',
    ];
    for (const name of sessionNames) vi.stubEnv(name, 'first');
    const first = keyOf(dir, tree, ['npm', 'run', 'test']);

    for (const name of sessionNames) vi.stubEnv(name, 'second');
    expect(keyOf(dir, tree, ['npm', 'run', 'test'])).toBe(first);
  });

  it('does not change with the identity of a team worker', () => {
    const dir = makeRepo(join(workspace(), 'repo'));
    const tree = treeId(dir);
    vi.stubEnv('OMC_TEAM_WORKER', 'team-a/worker-1');
    const first = keyOf(dir, tree, ['npm', 'run', 'test']);

    vi.stubEnv('OMC_TEAM_WORKER', 'team-a/worker-2');
    expect(keyOf(dir, tree, ['npm', 'run', 'test'])).toBe(first);
  });

  it.skipIf(WINDOWS)('reads the version of go through go version', () => {
    const dir = makeRepo(join(workspace(), 'repo'));
    const bin = join(workspace(), 'bin');
    mkdirSync(bin);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
    const go = join(bin, 'go');
    const tree = treeId(dir);
    writeFakeGo(go, 'go version go1.0 test/fake');
    const first = keyOf(dir, tree, ['go', 'test', './...']);
    expect(first).not.toBeNull();

    writeFakeGo(go, 'go version go2.0 test/fake');
    expect(keyOf(dir, tree, ['go', 'test', './...'])).not.toBe(first);
  });

  it('names the copy when the run started from an ignored entry that the run removed', () => {
    const dir = makeRepo(join(workspace(), 'repo'));
    ignore(dir, 'local-cache/');
    mkdirSync(join(dir, 'local-cache'));
    writeFileSync(join(dir, 'local-cache', 'cache.bin'), 'x\n');
    const start = readRunPoint(dir, dir);
    rmSync(join(dir, 'local-cache'), { recursive: true });
    const end = readRunPoint(dir, dir);
    const tree = treeId(dir);
    const argv = ['npm', 'run', 'test'];

    const shared = passKey({ root: dir, treeId: tree, argv, cwd: dir, point: end });
    const bound = passKey({ root: dir, treeId: tree, argv, cwd: dir, point: end, startPoint: start });
    expect(shared).not.toBeNull();
    expect(bound).not.toBe(shared);
    // The key written for the run is the key that a read at the state the run started from finds.
    expect(bound).toBe(passKey({ root: dir, treeId: tree, argv, cwd: dir, point: start }));
  });

  it('names the copy when the run left an ignored entry that the run started without', () => {
    const dir = makeRepo(join(workspace(), 'repo'));
    ignore(dir, 'local-cache/');
    const start = readRunPoint(dir, dir);
    mkdirSync(join(dir, 'local-cache'));
    writeFileSync(join(dir, 'local-cache', 'cache.bin'), 'x\n');
    const end = readRunPoint(dir, dir);
    const tree = treeId(dir);
    const argv = ['npm', 'run', 'test'];

    const bound = passKey({ root: dir, treeId: tree, argv, cwd: dir, point: end, startPoint: start });
    expect(bound).not.toBeNull();
    expect(bound).toBe(passKey({ root: dir, treeId: tree, argv, cwd: dir, point: end }));
  });

  it('keeps the key of a run shared by two copies when neither state has an unknown ignored entry', () => {
    const base = workspace();
    const first = makeRepo(join(base, 'first'));
    const second = makeRepo(join(base, 'second'));
    const tree = treeId(first);
    const argv = ['npm', 'run', 'test'];
    const pointOf = (dir: string) => readRunPoint(dir, dir);

    const firstKey = passKey({ root: first, treeId: tree, argv, cwd: first, point: pointOf(first), startPoint: pointOf(first) });
    expect(firstKey).not.toBeNull();
    expect(passKey({ root: second, treeId: tree, argv, cwd: second, point: pointOf(second), startPoint: pointOf(second) })).toBe(
      firstKey,
    );
  });
});

describe('readRunPoint', () => {
  it('is the same while the .env files and lock files stay, and differs once one of them changes', () => {
    const dir = makeRepo(join(workspace(), 'repo'));
    writeFileSync(join(dir, '.env.local'), 'A=1\n');
    const before = stateOf(dir, dir);
    expect(before).not.toBeNull();
    expect(stateOf(dir, dir)).toBe(before);

    writeFileSync(join(dir, '.env.local'), 'A=22\n');
    expect(stateOf(dir, dir)).not.toBe(before);
  });

  it('changes with a lock file of the command directory', () => {
    const dir = makeRepo(join(workspace(), 'repo'));
    const web = join(dir, 'web');
    mkdirSync(join(web, 'node_modules'), { recursive: true });
    writeFileSync(join(web, 'node_modules', '.package-lock.json'), '{"lockfileVersion":3}\n');
    const before = stateOf(dir, web);

    writeFileSync(join(web, 'node_modules', '.package-lock.json'), '{"lockfileVersion":4}\n');
    expect(stateOf(dir, web)).not.toBe(before);
  });

  it('ignores the caches that a run creates', () => {
    const dir = makeRepo(join(workspace(), 'repo'));
    const before = stateOf(dir, dir);

    mkdirSync(join(dir, 'dist'));
    writeFileSync(join(dir, 'dist', 'out.js'), 'x\n');
    expect(stateOf(dir, dir)).toBe(before);
  });

  it('is null outside a repository', () => {
    expect(readRunPoint(workspace(), workspace())).toBeNull();
  });
});

describe('forgetPass', () => {
  it('removes the stored pass of its key and keeps the others', () => {
    writePass(KEY, 1);
    writePass(OTHER_KEY, 2);

    forgetPass(KEY);

    expect(readPass(KEY)).toBeNull();
    expect(readPass(OTHER_KEY)).toMatchObject({ durationMs: 2 });
  });

  it('does nothing for a null key, a malformed key or a key without a pass', () => {
    expect(() => forgetPass(null)).not.toThrow();
    expect(() => forgetPass('../escape')).not.toThrow();
    expect(() => forgetPass(KEY)).not.toThrow();
  });
});

describe('readPass and writePass', () => {
  it('reads back a pass that was written for the key', () => {
    writePass(KEY, 1500);

    expect(readPass(KEY)).toMatchObject({ version: PASS_FORMAT_VERSION, durationMs: 1500 });
  });

  it('does not use a pass older than 24 hours and uses one younger than that', () => {
    mkdirSync(state, { recursive: true });
    const record = (passedAt: number) => JSON.stringify({ version: PASS_FORMAT_VERSION, passedAt, durationMs: 1 });
    writeFileSync(join(state, `${KEY}.json`), record(Date.now() - 25 * HOUR_MS));
    expect(readPass(KEY)).toBeNull();

    writeFileSync(join(state, `${KEY}.json`), record(Date.now() - 23 * HOUR_MS));
    expect(readPass(KEY)).toMatchObject({ durationMs: 1 });
  });

  it('does not use a damaged record or a record of another format', () => {
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, `${KEY}.json`), '{not json');
    expect(readPass(KEY)).toBeNull();

    writeFileSync(join(state, `${KEY}.json`), JSON.stringify({ version: 0, passedAt: Date.now(), durationMs: 1 }));
    expect(readPass(KEY)).toBeNull();
  });

  it('removes expired and damaged records on the next write and keeps the fresh ones', () => {
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, `${KEY}.json`), JSON.stringify({ version: PASS_FORMAT_VERSION, passedAt: Date.now() - 25 * HOUR_MS, durationMs: 1 }));
    writeFileSync(join(state, `${OTHER_KEY}.json`), '{not json');

    writePass('c'.repeat(64), 2);

    expect(existsSync(join(state, `${KEY}.json`))).toBe(false);
    expect(existsSync(join(state, `${OTHER_KEY}.json`))).toBe(false);
    expect(readPass('c'.repeat(64))).toMatchObject({ durationMs: 2 });
  });

  it('neither reads nor writes with OMC_CHECK_REUSE=0', () => {
    writePass(KEY, 1);
    expect(readPass(KEY)).not.toBeNull();

    vi.stubEnv('OMC_CHECK_REUSE', '0');
    expect(readPass(KEY)).toBeNull();
    writePass(OTHER_KEY, 1);
    expect(existsSync(join(state, `${OTHER_KEY}.json`))).toBe(false);
  });

  it('never throws for a null, malformed or non-finite input', () => {
    expect(readPass(null)).toBeNull();
    expect(readPass('../escape')).toBeNull();
    expect(() => writePass(null, 1)).not.toThrow();
    expect(() => writePass('not-a-key', 1)).not.toThrow();
    expect(() => writePass(KEY, Number.NaN)).not.toThrow();
    expect(readPass(KEY)).toBeNull();
  });

  it('never throws when the state directory cannot be created', () => {
    mkdirSync(join(state, '..'), { recursive: true });
    writeFileSync(state, 'not a directory');

    expect(() => writePass(KEY, 1)).not.toThrow();
    expect(readPass(KEY)).toBeNull();
  });
});
