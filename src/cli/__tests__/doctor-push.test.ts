import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { checkPush } from '../../../scripts/lib/push-check.mjs';
import { doctorPushCommand } from '../commands/doctor-push.js';

vi.mock('../../../scripts/lib/push-check.mjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../scripts/lib/push-check.mjs')>();
  return { ...actual, checkPush: vi.fn(actual.checkPush) };
});

const POSIX = process.platform !== 'win32';
const GITHUB_URL = 'https://github.com/acme/app.git';
const SSH_URL = 'ssh://nobody:hunter2@example.invalid/x.git';
const created: string[] = [];

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function tempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), `omc-doctor-push-${prefix}-`)));
  created.push(dir);
  return dir;
}

// Shared by all tests: an empty global git config, and the ssh stand-in.
const SHARED = tempDir('shared');
const EMPTY_GLOBAL_CONFIG = join(SHARED, 'gitconfig');
const SSH_STUB = join(SHARED, 'ssh-stub.mjs');
writeFileSync(EMPTY_GLOBAL_CONFIG, '');
// Stands in for ssh: it writes DOCTOR_PUSH_TEST_STDERR to stderr and fails like ssh.
writeFileSync(SSH_STUB, "process.stderr.write(process.env.DOCTOR_PUSH_TEST_STDERR ?? '');\nprocess.exit(255);\n");
const NODE = process.execPath.replace(/\\/g, '/');
const STUB_COMMAND = `"${NODE}" "${SSH_STUB.replace(/\\/g, '/')}"`;

// The environment of a test: the developer's own, without git, GitHub, OMC and ssh settings, with an empty global git config,
// and with the home folders and the OMC home in the shared folder.
function testEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GIT_|OMC_|GH_|GITHUB_|SSH_)/.test(name)));
  return {
    ...base,
    GIT_CONFIG_GLOBAL: EMPTY_GLOBAL_CONFIG,
    GIT_CONFIG_NOSYSTEM: '1',
    HOME: SHARED,
    USERPROFILE: SHARED,
    OMC_HOME: SHARED,
    ...extra,
  };
}

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

function git(args: string[], cwd?: string): string {
  return execFileSync('git', cwd === undefined ? args : ['-C', cwd, ...args], { encoding: 'utf8', env: testEnv(IDENTITY) }).trim();
}

// A repository with one commit and no remote.
function commitRepo(): string {
  const dir = join(tempDir('repo'), 'work');
  git(['init', '-q', dir]);
  git(['-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '--allow-empty', '-m', 'init'], dir);
  return dir;
}

// A local bare repository, the only remote these tests push to.
function bareRepo(name: string): string {
  const dir = join(tempDir('remote'), `${name}.git`);
  git(['init', '-q', '--bare', dir]);
  return dir;
}

// A repository whose origin is a GitHub address. git rewrites that address to a local bare repository, so the push stays on this machine.
function githubRepo(url = GITHUB_URL): string {
  const work = commitRepo();
  const bare = bareRepo('github');
  git(['remote', 'add', 'origin', url], work);
  git(['config', `url.${bare}.insteadOf`, url], work);
  return work;
}

function sshRemoteRepo(): string {
  const work = commitRepo();
  git(['remote', 'add', 'origin', SSH_URL], work);
  return work;
}

// A gh stand-in on PATH. It logs its arguments; DOCTOR_PUSH_TEST_GH_MODE=refuse makes `auth status` fail.
function ghEnv(mode: 'ok' | 'refuse', log: string): NodeJS.ProcessEnv {
  const binDir = join(tempDir('gh'), 'bin');
  mkdirSync(binDir);
  const gh = join(binDir, 'gh');
  writeFileSync(
    gh,
    `#!/bin/sh
echo "$*" >> "${log}"
if [ "$DOCTOR_PUSH_TEST_GH_MODE" = refuse ]; then exit 1; fi
exit 0
`,
  );
  chmodSync(gh, 0o755);
  return testEnv({
    PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
    DOCTOR_PUSH_TEST_GH_MODE: mode,
  });
}

// The git that a spawn of 'git' finds on PATH.
function realGit(): string {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir !== '' && existsSync(join(dir, 'git'))) return join(dir, 'git');
  }
  throw new Error('git is not on PATH');
}

// A PATH with git and without gh. Only git is linked into a folder of its own, since the folder of git may hold gh as well.
function noGhEnv(): NodeJS.ProcessEnv {
  const binDir = join(tempDir('no-gh'), 'bin');
  mkdirSync(binDir);
  symlinkSync(realGit(), join(binDir, 'git'));
  // git starts its helpers, such as git-receive-pack for the local push, from its exec path, which a linked git cannot find.
  const execPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8', env: testEnv() }).trim();
  return testEnv({ PATH: binDir, GIT_EXEC_PATH: execPath });
}

// Runs the command and returns its exit code and everything it printed with console.log.
async function runDoctorPush(options: { pr?: boolean; json?: boolean }, cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  try {
    const code = await doctorPushCommand(options, cwd, env);
    return { code, out: lines.join('\n') };
  } finally {
    spy.mockRestore();
  }
}

describe('omc doctor push', () => {
  it('exits 0 and reports ok for a local bare repository, and pushes no ref', async () => {
    const work = commitRepo();
    const bare = bareRepo('local');
    git(['remote', 'add', 'origin', bare], work);

    const { code, out } = await runDoctorPush({ json: true }, work, testEnv());

    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ ok: true, push: 'ok', gh: 'skipped', reason: null, remote: 'origin', host: null });
    expect(git(['for-each-ref'], bare)).toBe('');
  });

  it('prints the ok line in text mode', async () => {
    const work = commitRepo();
    git(['remote', 'add', 'origin', bareRepo('local')], work);

    const { code, out } = await runDoctorPush({}, work, testEnv());

    expect(code).toBe(0);
    expect(out).toBe('Push check: ok, git push to origin would work.');
  });

  it('exits 1 with a skipped check when the project has no remote', async () => {
    const work = commitRepo();

    const { code, out } = await runDoctorPush({}, work, testEnv());

    expect(code).toBe(1);
    expect(out).toBe('Push check: skipped, this directory has no git repository, commit or remote to push to.');
  });

  it('checks the push with the 20 second limit', async () => {
    vi.mocked(checkPush).mockClear();
    const work = commitRepo();
    git(['remote', 'add', 'origin', bareRepo('local')], work);

    await runDoctorPush({}, work, testEnv());

    expect(checkPush).toHaveBeenCalledWith(expect.objectContaining({ cwd: work, pr: false, timeoutMs: 20_000 }));
  });

  it.skipIf(!POSIX)('exits 1 with the reason of a failed push, and does not print the text of git', async () => {
    const work = sshRemoteRepo();
    const env = testEnv({
      GIT_SSH_COMMAND: STUB_COMMAND,
      DOCTOR_PUSH_TEST_STDERR: "fatal: Authentication failed for 'ssh://nobody:hunter2@example.invalid/x.git'",
    });

    const text = await runDoctorPush({}, work, env);
    const json = await runDoctorPush({ json: true }, work, env);

    expect(text.code).toBe(1);
    expect(text.out).toBe(
      'Push check: git push to origin would fail (not logged in). Run gh auth login and gh auth setup-git, or save a login for this remote.',
    );
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out)).toMatchObject({ ok: false, push: 'failed', reason: 'auth', remote: 'origin' });
    expect(text.out).not.toContain('hunter2');
    expect(json.out).not.toContain('hunter2');
  });

  it.skipIf(!POSIX)('exits 1 with --pr when gh is not logged in', async () => {
    const work = githubRepo();
    const ghLog = join(tempDir('gh-log'), 'gh.log');

    const { code, out } = await runDoctorPush({ pr: true }, work, ghEnv('refuse', ghLog));

    expect(code).toBe(1);
    expect(out).toBe(
      'Push check: ok, git push to origin would work.\nPush check: gh is not logged in on github.com, so a pull request cannot be opened. Run gh auth login.',
    );
  });

  it.skipIf(!POSIX)('names the GHE host and its --hostname flag when gh is not logged in there', async () => {
    const work = githubRepo('https://acme.ghe.com/acme/app.git');
    const ghLog = join(tempDir('gh-log'), 'gh.log');

    const { code, out } = await runDoctorPush({ pr: true }, work, ghEnv('refuse', ghLog));

    expect(code).toBe(1);
    expect(out).toBe(
      'Push check: ok, git push to origin would work.\nPush check: gh is not logged in on acme.ghe.com, so a pull request cannot be opened. Run gh auth login --hostname acme.ghe.com.',
    );
  });

  it.skipIf(!POSIX)('exits 0 with --pr when gh is logged in', async () => {
    const work = githubRepo();
    const ghLog = join(tempDir('gh-log'), 'gh.log');

    const { code, out } = await runDoctorPush({ pr: true }, work, ghEnv('ok', ghLog));

    expect(code).toBe(0);
    expect(out).toBe('Push check: ok, git push to origin would work.\nPush check: gh is logged in, so a pull request can be opened.');
  });

  it.skipIf(!POSIX)('reports gh as missing, not logged out, when gh cannot be started, and exits 1', async () => {
    const work = githubRepo();
    const env = noGhEnv();

    const text = await runDoctorPush({ pr: true }, work, env);
    const json = await runDoctorPush({ pr: true, json: true }, work, env);

    expect(text.code).toBe(1);
    expect(text.out).toBe(
      'Push check: ok, git push to origin would work.\nPush check: gh could not be started, so a pull request cannot be opened. Install the GitHub CLI (gh) and check that it runs.',
    );
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out)).toMatchObject({ ok: false, push: 'ok', gh: 'missing', host: 'github.com' });
  });

  it.skipIf(!POSIX)('does not ask gh without --pr', async () => {
    const work = githubRepo();
    const ghLog = join(tempDir('gh-log'), 'gh.log');

    const { code } = await runDoctorPush({}, work, ghEnv('refuse', ghLog));

    expect(code).toBe(0);
    expect(existsSync(ghLog)).toBe(false);
  });
});
