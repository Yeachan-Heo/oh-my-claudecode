/**
 * The host side of the remote worker operations that prepare a worker and move its bytes: workerPrepare, storeUpload and openDownload.
 * Each test runs against a real git repository in a temporary config root. Symlink cases are skipped on Windows, where creating
 * links needs a privilege the test does not ask for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RemoteError } from '../../../scripts/lib/remote-runs.mjs';
import { remoteWorkerId } from '../remote-protocol.js';
import { openDownload, storeUpload, workerPrepare } from '../remote-host.js';
import { stagingPath, workerRef, workerStateRoot } from '../remote-host-store.js';

const hooks = vi.hoisted(() => ({ beforeBundleCreate: undefined as (() => void) | undefined }));

// Lets a test run code between the reads of the host and `git bundle create`, as a worker that commits meanwhile would.
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFileSync: ((...args: Parameters<typeof actual.execFileSync>) => {
      const argv: readonly unknown[] = args[1] ?? [];
      const hook = hooks.beforeBundleCreate;
      if (hook !== undefined && argv.includes('bundle') && argv.includes('create')) {
        hooks.beforeBundleCreate = undefined;
        hook();
      }
      return actual.execFileSync(...args);
    }) as typeof actual.execFileSync,
  };
});

const TEAM = 'team-a';
const WORKER = 'w1';
const GRANT = 'alpha';
const OTHER_GRANT = 'beta';
const ID = remoteWorkerId(TEAM, WORKER, 'instance-1');
const READY_MARKER = 'worktree.ready';
const ENV_KEYS = ['OMC_HOME', 'HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'GIT_CONFIG_NOSYSTEM'] as const;
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'author@example.invalid',
  GIT_COMMITTER_NAME: 'Test Committer',
  GIT_COMMITTER_EMAIL: 'committer@example.invalid',
};

let root: string;
let repo: string;
let commit: string;
const savedEnv = new Map<string, string | undefined>();

interface UploadOptions {
  grant?: string;
  path?: string;
  sha256?: string;
  staged?: string;
}

interface DownloadOptions {
  grant?: string;
  path?: string;
  since?: unknown;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
}

function sha(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeRepo(): { repo: string; commit: string } {
  const dir = join(root, 'repo');
  mkdirSync(dir);
  git(dir, ['init', '-q']);
  writeFileSync(join(dir, 'README.md'), 'base\n');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-q', '-m', 'base']);
  return { repo: dir, commit: git(dir, ['rev-parse', 'HEAD']).trim() };
}

/** A repository of the leader with one commit the host repository does not have, as a bundle: the bytes and the commit. */
function leaderBundle(): { bytes: Buffer; head: string } {
  const leader = join(root, 'leader');
  git(root, ['clone', '-q', repo, leader]);
  writeFileSync(join(leader, 'LEADER.md'), 'from the leader\n');
  git(leader, ['add', 'LEADER.md']);
  git(leader, ['commit', '-q', '-m', 'leader']);
  const head = git(leader, ['rev-parse', 'HEAD']).trim();
  const file = join(root, 'leader.bundle');
  git(leader, ['bundle', 'create', file, 'HEAD']);
  return { bytes: readFileSync(file), head };
}

function trust(paths: string[]): void {
  writeFileSync(join(root, 'remote-workspaces.json'), JSON.stringify(paths));
}

function workerDir(): string {
  return join(root, 'remote-workers', ID);
}

function worktree(): string {
  return join(workerDir(), 'worktree');
}

function stateRoot(): string {
  return workerStateRoot(ID, TEAM);
}

function filesIn(): string {
  return join(stateRoot(), 'workers', WORKER, 'files', 'in');
}

function filesOut(): string {
  return join(stateRoot(), 'workers', WORKER, 'files', 'out');
}

function inPath(name: string): string {
  return `workers/${WORKER}/files/in/${name}`;
}

function outPath(name: string): string {
  return `workers/${WORKER}/files/out/${name}`;
}

function spec(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    repo,
    team: TEAM,
    worker: WORKER,
    agent: 'claude',
    model: null,
    effort: null,
    role: null,
    base_commit: commit,
    ...overrides,
  };
}

function prepare(overrides: Record<string, unknown> = {}, grant = GRANT) {
  return workerPrepare({ grant, worker_id: ID, spec: spec(overrides) });
}

/** Stages bytes the way the server does before an upload: in a file the host later places or removes. */
function stage(bytes: Buffer): string {
  const path = stagingPath();
  writeFileSync(path, bytes);
  return path;
}

function upload(kind: 'bundle' | 'file', bytes: Buffer, options: UploadOptions = {}) {
  return storeUpload({
    grant: options.grant ?? GRANT,
    worker_id: ID,
    kind,
    path: options.path,
    sha256: options.sha256 ?? sha(bytes),
    staged: options.staged ?? stage(bytes),
  });
}

function download(kind: 'bundle' | 'file', options: DownloadOptions = {}) {
  return openDownload({
    grant: options.grant ?? GRANT,
    worker_id: ID,
    kind,
    path: options.path,
    since: options.since,
  });
}

function commitInWorktree(name: string, text: string): string {
  writeFileSync(join(worktree(), name), text);
  git(worktree(), ['add', name]);
  git(worktree(), ['commit', '-q', '-m', `add ${name}`]);
  return git(worktree(), ['rev-parse', 'HEAD']).trim();
}

function copyOf(opened: { file: string | null }): string {
  if (opened.file === null) throw new Error('the download has no staged copy');
  return opened.file;
}

/** The code of the RemoteError the async run rejects with, or undefined when it resolves or rejects with something else. */
async function codeOfAsync(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run();
  } catch (error) {
    return error instanceof RemoteError ? error.code : undefined;
  }
  return undefined;
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-host-')));
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  process.env.OMC_HOME = root;
  const home = join(root, 'home');
  mkdirSync(home);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = join(home, '.config');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  ({ repo, commit } = makeRepo());
  trust([repo]);
  writeFileSync(join(root, 'remote-ceiling.json'), JSON.stringify({ permission_mode: 'bypassPermissions' }));
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  rmSync(root, { recursive: true, force: true });
});

describe('worker_prepare', () => {
  it('refuses a repository that is not on the trusted list before anything is written', async () => {
    trust([]);
    expect(await codeOfAsync(() => prepare())).toBe('workspace_not_trusted');
    expect(existsSync(workerDir())).toBe(false);
  });

  it('refuses a trusted path that is inside a repository but is not its root', async () => {
    const sub = join(repo, 'sub');
    mkdirSync(sub);
    trust([sub]);
    expect(await codeOfAsync(() => prepare({ repo: sub }))).toBe('not_a_git_repository');
    expect(existsSync(workerDir())).toBe(false);
  });

  it('refuses a base commit that the repository does not have with repo_unrelated and creates no directory', async () => {
    expect(await codeOfAsync(() => prepare({ base_commit: '0'.repeat(40) }))).toBe('repo_unrelated');
    expect(existsSync(workerDir())).toBe(false);
  });

  it('refuses a host whose ceiling is not bypassPermissions with worker_needs_bypass_ceiling before anything is written', async () => {
    writeFileSync(join(root, 'remote-ceiling.json'), JSON.stringify({ permission_mode: 'default' }));
    expect(await codeOfAsync(() => prepare())).toBe('worker_needs_bypass_ceiling');
    expect(existsSync(workerDir())).toBe(false);
  });

  it('creates the worktree on the base commit, names the branch after the worker and records the grant in spec.json', async () => {
    const result = await prepare();
    expect(result).toEqual({ event: 'prepared', worker_id: ID, branch: `omc-remote/${ID}` });
    expect(existsSync(join(worktree(), 'README.md'))).toBe(true);
    const stored = JSON.parse(readFileSync(join(workerDir(), 'spec.json'), 'utf8')) as Record<string, unknown>;
    expect(stored.grant).toBe(GRANT);
    expect(typeof stored.digest).toBe('string');
    expect(existsSync(filesIn())).toBe(true);
    expect(existsSync(filesOut())).toBe(true);
    expect(existsSync(join(workerDir(), READY_MARKER))).toBe(true);
  });

  it('rebuilds a worktree without the ready marker, so a copy an operation left unfinished is not taken for a complete one', async () => {
    await prepare();
    rmSync(join(workerDir(), READY_MARKER));
    rmSync(join(worktree(), 'README.md'));
    expect(await prepare()).toEqual({ event: 'prepared', worker_id: ID, branch: `omc-remote/${ID}` });
    expect(readFileSync(join(worktree(), 'README.md'), 'utf8')).toBe('base\n');
  });

  it('rebuilds a locked worktree without the ready marker, so an interrupted worktree add does not block the next prepare', async () => {
    await prepare();
    git(repo, ['worktree', 'lock', worktree()]);
    rmSync(join(workerDir(), READY_MARKER));
    expect(await prepare()).toEqual({ event: 'prepared', worker_id: ID, branch: `omc-remote/${ID}` });
    expect(readFileSync(join(worktree(), 'README.md'), 'utf8')).toBe('base\n');
  });

  it('accepts the same spec again as reused and refuses a different spec for the same worker with worker_conflict', async () => {
    await prepare();
    expect(await prepare()).toEqual({ event: 'prepared', worker_id: ID, branch: `omc-remote/${ID}`, reused: true });
    expect(await codeOfAsync(() => prepare({ initial_prompt: 'another task' }))).toBe('worker_conflict');
  });

  it('refuses a spec that carries a grant with bad_request, since the host adds the grant itself', async () => {
    expect(await codeOfAsync(() => workerPrepare({ grant: GRANT, worker_id: ID, spec: spec({ grant: GRANT }) }))).toBe('bad_request');
    expect(existsSync(workerDir())).toBe(false);
  });

  it('refuses a grant name that is not a grant with bad_request', async () => {
    expect(await codeOfAsync(() => prepare({}, 'bad grant!'))).toBe('bad_request');
  });

  it('refuses a worker of another grant as worker_not_found and leaves its spec as it was', async () => {
    await prepare();
    expect(await codeOfAsync(() => prepare({}, OTHER_GRANT))).toBe('worker_not_found');
    const stored = JSON.parse(readFileSync(join(workerDir(), 'spec.json'), 'utf8')) as Record<string, unknown>;
    expect(stored.grant).toBe(GRANT);
  });

  it('refuses an unknown agent type and a relative repository path with bad_request', async () => {
    expect(await codeOfAsync(() => prepare({ agent: 'no-such-agent' }))).toBe('bad_request');
    expect(await codeOfAsync(() => prepare({ repo: 'relative/repo' }))).toBe('bad_request');
  });

  it('refuses a worker id that does not belong to the spec with bad_request', async () => {
    expect(await codeOfAsync(() => workerPrepare({ grant: GRANT, worker_id: 'other-w9-0123456789abcdef', spec: spec() }))).toBe('bad_request');
  });

  it('places a commit that only a bundle of the grant holds in the copy, and removes the bundle once it is used', async () => {
    const { bytes, head } = leaderBundle();
    await upload('bundle', bytes);
    expect(existsSync(join(workerDir(), `in-${GRANT}.bundle`))).toBe(true);
    await prepare({ base_commit: head });
    expect(git(worktree(), ['rev-parse', 'HEAD']).trim()).toBe(head);
    expect(existsSync(join(workerDir(), `in-${GRANT}.bundle`))).toBe(false);
  });

  it('does not use the bundle of another grant, and leaves that bundle where it is', async () => {
    const { bytes, head } = leaderBundle();
    await upload('bundle', bytes, { grant: GRANT });
    expect(await codeOfAsync(() => prepare({ base_commit: head }, OTHER_GRANT))).toBe('repo_unrelated');
    expect(existsSync(worktree())).toBe(false);
    expect(existsSync(join(workerDir(), `in-${GRANT}.bundle`))).toBe(true);
  });

  it('restores the commits of the worker when only its copy was removed', async () => {
    await prepare();
    const work = commitInWorktree('agent.txt', 'work\n');
    rmSync(worktree(), { recursive: true, force: true });
    expect(await prepare()).toEqual({ event: 'prepared', worker_id: ID, branch: `omc-remote/${ID}` });
    expect(git(worktree(), ['rev-parse', 'HEAD']).trim()).toBe(work);
  });
});

describe('storeUpload', () => {
  it('refuses a bundle whose bytes do not match the sha256, places nothing and removes the staged bytes', async () => {
    const { bytes } = leaderBundle();
    const staged = stage(bytes);
    expect(await codeOfAsync(() => upload('bundle', bytes, { sha256: sha('other'), staged }))).toBe('hash_mismatch');
    expect(existsSync(join(workerDir(), `in-${GRANT}.bundle`))).toBe(false);
    expect(existsSync(staged)).toBe(false);
  });

  it('refuses a bundle of another grant when the worker already belongs to a grant, with worker_not_found', async () => {
    await prepare();
    const { bytes } = leaderBundle();
    expect(await codeOfAsync(() => upload('bundle', bytes, { grant: OTHER_GRANT }))).toBe('worker_not_found');
    expect(existsSync(join(workerDir(), `in-${OTHER_GRANT}.bundle`))).toBe(false);
  });

  it('refuses a file before worker_prepare with worker_not_found', async () => {
    const bytes = Buffer.from('early\n');
    const staged = stage(bytes);
    expect(await codeOfAsync(() => upload('file', bytes, { path: inPath('a.txt'), staged }))).toBe('worker_not_found');
    expect(existsSync(staged)).toBe(false);
  });

  it('places a file under files/in with its directories and returns its sha256', async () => {
    await prepare();
    const bytes = Buffer.from('hello\n');
    expect(await upload('file', bytes, { path: inPath('sub/new.txt') })).toEqual({ event: 'stored', sha256: sha(bytes) });
    expect(readFileSync(join(filesIn(), 'sub', 'new.txt'), 'utf8')).toBe('hello\n');
  });

  it('refuses a file whose bytes do not match the sha256, leaves no file and removes the staged bytes', async () => {
    await prepare();
    const bytes = Buffer.from('hello\n');
    const staged = stage(bytes);
    expect(await codeOfAsync(() => upload('file', bytes, { path: inPath('a.txt'), sha256: sha('other'), staged }))).toBe('hash_mismatch');
    expect(existsSync(join(filesIn(), 'a.txt'))).toBe(false);
    expect(existsSync(staged)).toBe(false);
  });

  it('refuses a path with a .. part with bad_request, writes nothing and removes the staged bytes', async () => {
    await prepare();
    const bytes = Buffer.from('x\n');
    const staged = stage(bytes);
    expect(await codeOfAsync(() => upload('file', bytes, { path: `workers/${WORKER}/files/in/../../escape.txt`, staged }))).toBe('bad_request');
    expect(existsSync(join(stateRoot(), 'workers', WORKER, 'escape.txt'))).toBe(false);
    expect(existsSync(staged)).toBe(false);
  });

  it('refuses a path outside files/in, including an absolute one, with bad_request', async () => {
    await prepare();
    expect(await codeOfAsync(() => upload('file', Buffer.from('x'), { path: `workers/${WORKER}/status.json` }))).toBe('bad_request');
    expect(await codeOfAsync(() => upload('file', Buffer.from('x'), { path: `/etc/${WORKER}.txt` }))).toBe('bad_request');
  });

  it('refuses a path under files/out with bad_request and writes nothing there', async () => {
    await prepare();
    expect(await codeOfAsync(() => upload('file', Buffer.from('x'), { path: outPath('a.txt') }))).toBe('bad_request');
    expect(existsSync(join(filesOut(), 'a.txt'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('refuses a file that is a link to a file outside files/in and leaves that file as it was', async () => {
    await prepare();
    const secret = join(root, 'outside', 'secret.txt');
    mkdirSync(join(root, 'outside'));
    writeFileSync(secret, 'secret\n');
    symlinkSync(secret, join(filesIn(), 'link.txt'));
    expect(await codeOfAsync(() => upload('file', Buffer.from('overwrite\n'), { path: inPath('link.txt') }))).toBe('bad_request');
    expect(readFileSync(secret, 'utf8')).toBe('secret\n');
  });

  it.skipIf(process.platform === 'win32')('refuses a file under a directory link that leads outside files/in', async () => {
    await prepare();
    const outsideDir = join(root, 'outside');
    mkdirSync(outsideDir);
    symlinkSync(outsideDir, join(filesIn(), 'linkdir'));
    expect(await codeOfAsync(() => upload('file', Buffer.from('x\n'), { path: inPath('linkdir/new.txt') }))).toBe('bad_request');
    expect(existsSync(join(outsideDir, 'new.txt'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('refuses a file when files/in is replaced by a link to another directory, and writes nothing there', async () => {
    await prepare();
    const outsideDir = join(root, 'outside');
    mkdirSync(outsideDir);
    rmSync(filesIn(), { recursive: true, force: true });
    symlinkSync(outsideDir, filesIn());
    expect(await codeOfAsync(() => upload('file', Buffer.from('x\n'), { path: inPath('new.txt') }))).toBe('bad_request');
    expect(existsSync(join(outsideDir, 'new.txt'))).toBe(false);
  });
});

describe('openDownload', () => {
  it('sends a file of files/out with the bytes it has, even when they are not text, and removes the copy when done', async () => {
    await prepare();
    const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x80]);
    writeFileSync(join(filesOut(), 'bin.dat'), bytes);
    const opened = await download('file', { path: outPath('bin.dat') });
    expect(opened.sha256).toBe(sha(bytes));
    expect(opened.size).toBe(bytes.length);
    const copy = copyOf(opened);
    expect(readFileSync(copy).equals(bytes)).toBe(true);
    await opened.done(true);
    expect(existsSync(copy)).toBe(false);
  });

  it('does not write delivered.json when a file is read', async () => {
    await prepare();
    writeFileSync(join(filesOut(), 'report.txt'), 'report\n');
    const opened = await download('file', { path: outPath('report.txt') });
    await opened.done(true);
    expect(existsSync(join(workerDir(), 'delivered.json'))).toBe(false);
  });

  it('answers a file that does not exist with no bytes', async () => {
    await prepare();
    const opened = await download('file', { path: outPath('missing.txt') });
    expect(opened).toMatchObject({ file: null, size: 0, sha256: null });
    await expect(opened.done(true)).resolves.toBeUndefined();
  });

  it('refuses a path under files/in or with a .. part with bad_request', async () => {
    await prepare();
    expect(await codeOfAsync(() => download('file', { path: inPath('a.txt') }))).toBe('bad_request');
    expect(await codeOfAsync(() => download('file', { path: `workers/${WORKER}/files/out/../../../secret.txt` }))).toBe('bad_request');
  });

  it.skipIf(process.platform === 'win32')('refuses to send a file when files/out is replaced by a link to another directory', async () => {
    await prepare();
    const outsideDir = join(root, 'outside');
    mkdirSync(outsideDir);
    writeFileSync(join(outsideDir, 'secret.txt'), 'secret\n');
    rmSync(filesOut(), { recursive: true, force: true });
    symlinkSync(outsideDir, filesOut());
    expect(await codeOfAsync(() => download('file', { path: outPath('secret.txt') }))).toBe('bad_request');
  });

  it.skipIf(process.platform === 'win32')('refuses a link in files/out that leads outside and sends nothing', async () => {
    await prepare();
    const secret = join(root, 'secret.txt');
    writeFileSync(secret, 'secret\n');
    symlinkSync(secret, join(filesOut(), 'leak.txt'));
    expect(await codeOfAsync(() => download('file', { path: outPath('leak.txt') }))).toBe('bad_request');
  });

  it('refuses a worker of another grant with worker_not_found', async () => {
    await prepare();
    expect(await codeOfAsync(() => download('file', { path: outPath('x.txt'), grant: OTHER_GRANT }))).toBe('worker_not_found');
  });

  it('sends a bundle of the commits of the worker and keeps its head only once the bundle is sent', async () => {
    await prepare();
    const work = commitInWorktree('agent.txt', 'work\n');
    const opened = await download('bundle', { since: commit });
    expect(opened.head).toBe(work);
    expect(opened.size).toBeGreaterThan(0);
    const copy = copyOf(opened);
    expect(git(repo, ['bundle', 'list-heads', copy])).toContain(`refs/heads/omc-remote/${ID}`);
    expect(git(repo, ['for-each-ref', 'refs/omc/remote'])).toBe('');
    await opened.done(true);
    expect(existsSync(copy)).toBe(false);
    expect(git(repo, ['rev-parse', workerRef(ID)]).trim()).toBe(work);
  });

  it('leaves the refs of the worker untouched when a bundle is not sent, and removes its copy', async () => {
    await prepare();
    commitInWorktree('agent.txt', 'work\n');
    const opened = await download('bundle', { since: commit });
    const copy = copyOf(opened);
    await opened.done(false);
    expect(existsSync(copy)).toBe(false);
    expect(git(repo, ['for-each-ref', 'refs/omc/remote'])).toBe('');
  });

  it('answers a bundle with no commits after since with no bytes and the head', async () => {
    await prepare();
    const work = commitInWorktree('agent.txt', 'work\n');
    const opened = await download('bundle', { since: work });
    expect(opened).toMatchObject({ file: null, size: 0, sha256: null, head: work });
  });

  it('uses the base commit when the repository does not know since', async () => {
    await prepare();
    const work = commitInWorktree('agent.txt', 'work\n');
    const opened = await download('bundle', { since: '1'.repeat(40) });
    expect(opened.size).toBeGreaterThan(0);
    expect(opened.head).toBe(work);
    await opened.done(false);
  });

  it('refuses a bundle once its repository is no longer on the trusted list, and sends nothing', async () => {
    await prepare();
    commitInWorktree('agent.txt', 'work\n');
    trust([]);
    expect(await codeOfAsync(() => download('bundle', { since: commit }))).toBe('workspace_not_trusted');
  });

  it('reports the head the bundle holds when the worker commits while the bundle is made', async () => {
    await prepare();
    commitInWorktree('agent.txt', 'work\n');
    let later = '';
    hooks.beforeBundleCreate = () => {
      later = commitInWorktree('more.txt', 'more\n');
    };
    const opened = await download('bundle', { since: commit });
    expect(later).not.toBe('');
    expect(opened.head).toBe(later);
    const copy = copyOf(opened);
    expect(git(repo, ['bundle', 'list-heads', copy])).toContain(`${later} refs/heads/omc-remote/${ID}`);
    await opened.done(true);
    expect(git(repo, ['rev-parse', workerRef(ID)]).trim()).toBe(later);
  });

  it('refuses a since that is not a full commit id with bad_request', async () => {
    await prepare();
    expect(await codeOfAsync(() => download('bundle', { since: 'abc' }))).toBe('bad_request');
  });
});
