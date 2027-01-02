import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { doctorPushCommand } from '../cli/commands/doctor-push.js';
import { checkPush, pushCheckWarnings, pushFailureText, wantsPr, wantsPush } from '../../scripts/lib/push-check.mjs';
import type { PushFailureReason } from '../../scripts/lib/push-check.mjs';

const POSIX = process.platform !== 'win32';
const GITHUB_URL = 'https://github.com/acme/app.git';
const SSH_URL = 'ssh://nobody@example.invalid/x.git';
const created: string[] = [];

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), `omc-push-check-${prefix}-`)));
  created.push(dir);
  return dir;
}

// Shared by all tests: an empty global git config, and the ssh stand-in.
const SHARED = tempDir('shared');
const EMPTY_GLOBAL_CONFIG = join(SHARED, 'gitconfig');
const SSH_STUB = join(SHARED, 'ssh-stub.mjs');
writeFileSync(EMPTY_GLOBAL_CONFIG, '');
// Stands in for ssh: it logs the variables under test, writes PUSH_CHECK_TEST_STDERR to stderr and fails like ssh.
// PUSH_CHECK_TEST_SLEEP=1 keeps it running past any test timeout.
writeFileSync(
  SSH_STUB,
  [
    "import { appendFileSync } from 'node:fs';",
    'const env = process.env;',
    "appendFileSync(env.PUSH_CHECK_TEST_LOG, JSON.stringify({ sshCommand: env.GIT_SSH_COMMAND ?? null, terminalPrompt: env.GIT_TERMINAL_PROMPT ?? null, gcmInteractive: env.GCM_INTERACTIVE ?? null, gitAskpass: env.GIT_ASKPASS ?? null, sshAskpass: env.SSH_ASKPASS ?? null, sshAskpassRequire: env.SSH_ASKPASS_REQUIRE ?? null, lcAll: env.LC_ALL ?? null, ghToken: env.GH_TOKEN ?? null }) + '\\n');",
    "if (env.PUSH_CHECK_TEST_SLEEP === '1') await new Promise((done) => setTimeout(done, 15000));",
    "process.stderr.write(env.PUSH_CHECK_TEST_STDERR ?? '');",
    'process.exit(255);',
    '',
  ].join('\n'),
);
const NODE = process.execPath.replace(/\\/g, '/');
const STUB_COMMAND = `"${NODE}" "${SSH_STUB.replace(/\\/g, '/')}"`;

// The environment of a test: the developer's own, without git, GitHub, OMC and ssh settings, and with an empty global git config.
function testEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GIT_|OMC_|GH_|GITHUB_|SSH_)/.test(name)));
  return { ...base, GIT_CONFIG_GLOBAL: EMPTY_GLOBAL_CONFIG, GIT_CONFIG_NOSYSTEM: '1', ...extra };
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

// A repository with no commit and no remote.
function emptyRepo(): string {
  const dir = join(tempDir('repo'), 'work');
  git(['init', '-q', dir]);
  return dir;
}

// A repository with one commit and no remote.
function commitRepo(): string {
  const dir = emptyRepo();
  git(['-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '--allow-empty', '-m', 'init'], dir);
  return dir;
}

// A local bare repository, the only remote these tests push to.
function bareRepo(name: string): string {
  const dir = join(tempDir('remote'), `${name}.git`);
  git(['init', '-q', '--bare', dir]);
  return dir;
}

// A repository with one commit and a local remote for each name. Returns the current branch too.
function remotesRepo(names: string[]): { work: string; branch: string } {
  const work = commitRepo();
  for (const name of names) git(['remote', 'add', name, bareRepo(name)], work);
  return { work, branch: git(['symbolic-ref', '--short', 'HEAD'], work) };
}

// A repository whose origin is a GitHub address. git rewrites that address to a local bare repository, so the push stays on this machine.
function githubRepo(url = GITHUB_URL): string {
  const work = commitRepo();
  const bare = bareRepo('github');
  git(['remote', 'add', 'origin', url], work);
  git(['config', `url.${bare}.insteadOf`, url], work);
  return work;
}

// The `git push` calls of a run, read from a GIT_TRACE2_EVENT file.
function pushCommands(trace: string): string[][] {
  if (!existsSync(trace)) return [];
  return readFileSync(trace, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as { event?: string; argv?: string[] })
    .filter((event) => event.event === 'start' && event.argv?.[1] === 'push')
    .map((event) => event.argv ?? []);
}

function stubRuns(log: string): Array<Record<string, string | null>> {
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, string | null>);
}

function logFile(): string {
  return join(tempDir('log'), 'ssh.log');
}

function sshEnv(log: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  // GIT_SSH_VARIANT=ssh stops git from running the stand-in once more with -G to find out which ssh it is.
  return testEnv({ GIT_SSH_COMMAND: STUB_COMMAND, GIT_SSH_VARIANT: 'ssh', PUSH_CHECK_TEST_LOG: log, ...extra });
}

// A gh stand-in on PATH. It logs its arguments and prints a token for `auth token`. PUSH_CHECK_TEST_GH_MODE picks how `auth status` behaves:
// ok succeeds, old rejects --active as an unknown flag, refuse fails, sleep runs past any limit.
function ghEnv(mode: 'ok' | 'old' | 'refuse' | 'sleep', log: string): NodeJS.ProcessEnv {
  const binDir = join(tempDir('gh'), 'bin');
  mkdirSync(binDir);
  const gh = join(binDir, 'gh');
  writeFileSync(
    gh,
    `#!/bin/sh
echo "$*" >> "${log}"
if [ "$1" = auth ] && [ "$2" = token ]; then printf tok-work; exit 0; fi
case "$PUSH_CHECK_TEST_GH_MODE" in
  sleep) exec sleep 30.731 ;;
  refuse) exit 1 ;;
  old) case "$*" in *--active*) echo "unknown flag: --active" >&2; exit 1 ;; esac ;;
esac
exit 0
`,
  );
  chmodSync(gh, 0o755);
  return testEnv({
    PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
    PUSH_CHECK_TEST_GH_MODE: mode,
    GIT_ALLOW_PROTOCOL: 'file',
  });
}

// The `sleep 30.731` processes that ps lists, by the lines it prints. The odd duration is unique to the gh stand-in, so a sleep of
// another test is never counted.
function sleepProcesses(): string[] {
  return execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' })
    .split('\n')
    .filter((line) => /^\s*\d+ sleep 30\.731$/.test(line));
}

// The `sleep 30.731` processes that started after the snapshot `before`, once they have had up to 5 s to exit.
async function sleepsLeftAfter(before: string[]): Promise<string[]> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const left = sleepProcesses().filter((line) => !before.includes(line));
    if (left.length === 0) return left;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return sleepProcesses().filter((line) => !before.includes(line));
}

// The git program of this machine, found on PATH.
function realGit(): string {
  const dir = (process.env.PATH ?? '').split(delimiter).find((entry) => entry !== '' && existsSync(join(entry, 'git')));
  if (dir === undefined) throw new Error('git is not on PATH');
  return join(dir, 'git');
}

// A PATH with git and without gh. The git on it is a shim that runs the real git, so gh cannot be started.
function noGhEnv(): NodeJS.ProcessEnv {
  const binDir = join(tempDir('no-gh'), 'bin');
  mkdirSync(binDir);
  const shim = join(binDir, 'git');
  writeFileSync(shim, `#!/bin/sh\nexec "${realGit()}" "$@"\n`);
  chmodSync(shim, 0o755);
  return testEnv({ PATH: binDir, GIT_ALLOW_PROTOCOL: 'file' });
}

// The reason, the sample git error, and the text of each row of the failure table.
const FAILURE_CASES: Array<[PushFailureReason, string, string]> = [
  [
    'host-key',
    'Host key verification failed.',
    'Push check: git push to origin would fail (the SSH host key is unknown or has changed). Connect once with ssh and check the key.',
  ],
  [
    'ssh-key',
    'git@example.invalid: Permission denied (publickey).',
    'Push check: git push to origin would fail (the server did not accept your SSH key). Load the key with ssh-add, or check the key of this remote.',
  ],
  [
    'auth',
    'fatal: Authentication failed for ssh://example.invalid/x.git',
    'Push check: git push to origin would fail (not logged in). Run gh auth login and gh auth setup-git, or save a login for this remote.',
  ],
  [
    'permission',
    'ERROR: Permission to acme/app.git denied to someone.',
    'Push check: git push to origin would fail (this account may not push there). Ask for write access or push to your fork.',
  ],
  [
    'network',
    'ssh: Could not resolve hostname example.invalid: Name or service not known',
    'Push check: git push to origin would fail (the server cannot be reached). Check the network or the VPN.',
  ],
  [
    'other',
    'something unexpected happened',
    'Push check: git push to origin would fail. Run omc doctor push to check it again, or git push --dry-run to see the git message.',
  ],
];

describe('wantsPush and wantsPr', () => {
  it.each([
    ['Please push the branch', true],
    ['open a pull request', true],
    ['open a merge request', true],
    ['open a PR for this', true],
    ['fix it and open PRs', true],
    ['Wypchnij zmiany', true],
    ['we pushed nothing', false],
    ['open a pr', false],
    ['fix login', false],
  ])('wantsPush(%j) is %s', (prompt, expected) => {
    expect(wantsPush(prompt)).toBe(expected);
  });

  it.each([
    ['open a PR for this', true],
    ['fix it and open PRs', true],
    ['open a pull request', true],
    ['open a merge request', true],
    ['Please push the branch', false],
    ['open a pr', false],
    ['Wypchnij zmiany', false],
  ])('wantsPr(%j) is %s', (prompt, expected) => {
    expect(wantsPr(prompt)).toBe(expected);
  });
});

describe('pushFailureText', () => {
  it.each(FAILURE_CASES)('the %s row has its fixed text', (reason, _sample, text) => {
    expect(pushFailureText('origin', reason)).toBe(text);
  });
});

describe('pushCheckWarnings', () => {
  it('gives no warning when the push and gh are ok, or the check is skipped', () => {
    expect(pushCheckWarnings({ push: 'ok', gh: 'ok', reason: null, remote: 'origin', host: 'github.com' })).toEqual([]);
    expect(pushCheckWarnings({ push: 'skipped', gh: 'skipped', reason: null, remote: null, host: null })).toEqual([]);
  });

  it('gives the failed push its text, then the gh warning, in that order', () => {
    expect(
      pushCheckWarnings({ push: 'failed', gh: 'failed', reason: 'auth', remote: 'origin', host: 'github.com' }),
    ).toEqual([
      pushFailureText('origin', 'auth'),
      'Push check: gh is not logged in on github.com, so a pull request cannot be opened. Run gh auth login.',
    ]);
  });

  it('gives gh its own warning when gh could not be started, not a login warning', () => {
    expect(pushCheckWarnings({ push: 'ok', gh: 'missing', reason: null, remote: 'origin', host: 'github.com' })).toEqual([
      'Push check: gh could not be started, so a pull request cannot be opened. Install the GitHub CLI (gh) and check that it runs.',
    ]);
  });

  it('names the remote of a push that does not answer', () => {
    expect(pushCheckWarnings({ push: 'timeout', gh: 'skipped', reason: null, remote: 'fork', host: null })).toEqual([
      'Push check: no answer from fork in time, so push access is unknown.',
    ]);
  });

  it('says origin when the timeout came before any remote was chosen', () => {
    expect(pushCheckWarnings({ push: 'timeout', gh: 'skipped', reason: null, remote: null, host: null })).toEqual([
      'Push check: no answer from origin in time, so push access is unknown.',
    ]);
  });

  it('names the GHE host and its --hostname flag when gh is not logged in there', () => {
    expect(pushCheckWarnings({ push: 'ok', gh: 'failed', reason: null, remote: 'origin', host: 'acme.ghe.com' })).toEqual([
      'Push check: gh is not logged in on acme.ghe.com, so a pull request cannot be opened. Run gh auth login --hostname acme.ghe.com.',
    ]);
  });

  it('says gh did not answer in time', () => {
    expect(pushCheckWarnings({ push: 'ok', gh: 'timeout', reason: null, remote: 'origin', host: 'github.com' })).toEqual([
      'Push check: no answer from gh in time, so pull request access is unknown.',
    ]);
  });
});

describe('checkPush on a local bare repository', () => {
  it('pushes once with --dry-run and --no-verify, and creates no ref in the bare repository', async () => {
    const work = commitRepo();
    const bare = bareRepo('ok');
    git(['remote', 'add', 'origin', bare], work);
    const trace = join(tempDir('trace'), 'trace.jsonl');

    const result = await checkPush({ cwd: work, pr: false, env: testEnv({ GIT_TRACE2_EVENT: trace }), timeoutMs: 10_000 });

    expect(result).toEqual({ push: 'ok', gh: 'skipped', reason: null, remote: 'origin', host: null });
    expect(pushCommands(trace)).toEqual([
      ['git', 'push', '--dry-run', '--no-verify', '--no-recurse-submodules', 'origin', 'HEAD:refs/heads/omc-push-check'],
    ]);
    expect(git(['for-each-ref'], bare)).toBe('');
  });

  it('skips a repository without a commit, and does not push', async () => {
    const work = emptyRepo();
    git(['remote', 'add', 'origin', bareRepo('empty')], work);
    const trace = join(tempDir('trace'), 'trace.jsonl');

    const result = await checkPush({ cwd: work, pr: false, env: testEnv({ GIT_TRACE2_EVENT: trace }), timeoutMs: 10_000 });

    expect(result).toEqual({ push: 'skipped', gh: 'skipped', reason: null, remote: null, host: null });
    expect(pushCommands(trace)).toEqual([]);
  });

  it('skips a repository without a remote, and does not push', async () => {
    const work = commitRepo();
    const trace = join(tempDir('trace'), 'trace.jsonl');

    const result = await checkPush({ cwd: work, pr: false, env: testEnv({ GIT_TRACE2_EVENT: trace }), timeoutMs: 10_000 });

    expect(result).toEqual({ push: 'skipped', gh: 'skipped', reason: null, remote: null, host: null });
    expect(pushCommands(trace)).toEqual([]);
  });

  it('pushes to the pushRemote of the branch first', async () => {
    const { work, branch } = remotesRepo(['origin', 'b', 'c']);
    git(['config', `branch.${branch}.pushremote`, 'c'], work);
    git(['config', 'remote.pushdefault', 'b'], work);
    git(['config', `branch.${branch}.remote`, 'b'], work);

    expect(await checkPush({ cwd: work, pr: false, env: testEnv(), timeoutMs: 10_000 })).toMatchObject({ push: 'ok', remote: 'c' });
  });

  it('pushes to remote.pushDefault before the remote of the branch', async () => {
    const { work, branch } = remotesRepo(['origin', 'b', 'c']);
    git(['config', 'remote.pushdefault', 'b'], work);
    git(['config', `branch.${branch}.remote`, 'c'], work);

    expect(await checkPush({ cwd: work, pr: false, env: testEnv(), timeoutMs: 10_000 })).toMatchObject({ push: 'ok', remote: 'b' });
  });

  it('pushes to a branch setting that holds an address, and does not print the address', async () => {
    const work = commitRepo();
    const bare = bareRepo('address');
    git(['remote', 'add', 'origin', join(tempDir('missing'), 'gone.git')], work);
    const branch = git(['symbolic-ref', '--short', 'HEAD'], work);
    git(['config', `branch.${branch}.pushremote`, bare], work);

    const result = await checkPush({ cwd: work, pr: false, env: testEnv(), timeoutMs: 10_000 });

    expect(result).toEqual({ push: 'ok', gh: 'skipped', reason: null, remote: 'the branch remote', host: null });
    expect(JSON.stringify(result)).not.toContain(bare);
  });

  it('pushes to the remote of the branch before origin', async () => {
    const { work, branch } = remotesRepo(['origin', 'c']);
    git(['config', `branch.${branch}.remote`, 'c'], work);

    expect(await checkPush({ cwd: work, pr: false, env: testEnv(), timeoutMs: 10_000 })).toMatchObject({ push: 'ok', remote: 'c' });
  });
});

describe.skipIf(!POSIX)('checkPush with a push that fails or runs past its limit (posix)', () => {
  it.each(FAILURE_CASES)('a push refused with %s gets that reason and its fixed text', async (reason, stderr, text) => {
    const work = commitRepo();
    git(['remote', 'add', 'origin', SSH_URL], work);
    const log = logFile();

    const result = await checkPush({ cwd: work, pr: false, env: sshEnv(log, { PUSH_CHECK_TEST_STDERR: stderr }), timeoutMs: 10_000 });

    expect(result).toEqual({ push: 'failed', gh: 'skipped', reason, remote: 'origin', host: null });
    expect(pushFailureText('origin', reason)).toBe(text);
    expect(stubRuns(log)).toHaveLength(1);
  });

  it('takes the first row that matches the error', async () => {
    const work = commitRepo();
    git(['remote', 'add', 'origin', SSH_URL], work);

    const result = await checkPush({
      cwd: work,
      pr: false,
      env: sshEnv(logFile(), { PUSH_CHECK_TEST_STDERR: 'Permission to acme/app.git denied. Authentication failed' }),
      timeoutMs: 10_000,
    });

    expect(result).toMatchObject({ push: 'failed', reason: 'auth' });
  });

  it('never returns the text of git, which can carry a password', async () => {
    const work = commitRepo();
    git(['remote', 'add', 'origin', 'ssh://nobody:hunter2@example.invalid/x.git'], work);

    const result = await checkPush({
      cwd: work,
      pr: false,
      env: sshEnv(logFile(), { PUSH_CHECK_TEST_STDERR: 'Authentication failed for ssh://nobody:hunter2@example.invalid/x.git' }),
      timeoutMs: 10_000,
    });

    expect(result).toMatchObject({ push: 'failed', reason: 'auth' });
    expect(JSON.stringify(result)).not.toContain('hunter2');
  });

  it('answers timeout for the push when the remote does not answer in time', async () => {
    const work = commitRepo();
    git(['remote', 'add', 'origin', SSH_URL], work);
    const started = Date.now();

    const result = await checkPush({
      cwd: work,
      pr: false,
      env: sshEnv(logFile(), { PUSH_CHECK_TEST_SLEEP: '1' }),
      timeoutMs: 1_000,
    });

    expect(result).toEqual({ push: 'timeout', gh: 'skipped', reason: null, remote: 'origin', host: null });
    expect(Date.now() - started).toBeLessThan(8_000);
  });

  it('names the remote that does not answer when it is not origin', async () => {
    const work = commitRepo();
    git(['remote', 'add', 'fork', SSH_URL], work);
    git(['config', 'remote.pushdefault', 'fork'], work);

    const result = await checkPush({
      cwd: work,
      pr: false,
      env: sshEnv(logFile(), { PUSH_CHECK_TEST_SLEEP: '1' }),
      timeoutMs: 1_000,
    });

    expect(result).toEqual({ push: 'timeout', gh: 'skipped', reason: null, remote: 'fork', host: null });
    expect(pushCheckWarnings(result)).toEqual(['Push check: no answer from fork in time, so push access is unknown.']);
  });

  it('keeps the ssh command the user set', async () => {
    const work = commitRepo();
    git(['remote', 'add', 'origin', SSH_URL], work);
    const log = logFile();

    await checkPush({ cwd: work, pr: false, env: sshEnv(log), timeoutMs: 10_000 });

    expect(stubRuns(log)).toEqual([expect.objectContaining({ sshCommand: STUB_COMMAND })]);
  });

  it('turns the git and ssh prompts off in the push without OMC_GIT_NO_PROMPTS', async () => {
    const work = commitRepo();
    git(['remote', 'add', 'origin', SSH_URL], work);
    const log = logFile();

    await checkPush({ cwd: work, pr: false, env: sshEnv(log), timeoutMs: 10_000 });

    expect(stubRuns(log)[0]).toMatchObject({
      terminalPrompt: '0',
      gcmInteractive: 'never',
      gitAskpass: '',
      sshAskpass: '',
      sshAskpassRequire: 'force',
    });
  });

  it('gives the push the git prompt defaults of OMC_GIT_NO_PROMPTS and LC_ALL=C', async () => {
    const work = commitRepo();
    git(['remote', 'add', 'origin', SSH_URL], work);
    const log = logFile();

    await checkPush({ cwd: work, pr: false, env: sshEnv(log, { OMC_GIT_NO_PROMPTS: '1' }), timeoutMs: 10_000 });

    expect(stubRuns(log)[0]).toMatchObject({ terminalPrompt: '0', lcAll: 'C' });
  });

  it('gives the push the token of the project account, and the result does not carry it', async () => {
    const work = commitRepo();
    git(['remote', 'add', 'origin', SSH_URL], work);
    git(['config', 'omc.githubAccount', 'work'], work);
    git(['config', 'omc.githubHost', 'github.com'], work);
    const log = logFile();
    const ghLog = join(tempDir('gh-log'), 'gh.log');

    const result = await checkPush({
      cwd: work,
      pr: false,
      env: {
        ...ghEnv('ok', ghLog),
        GIT_ALLOW_PROTOCOL: 'ssh:file',
        GIT_SSH_COMMAND: STUB_COMMAND,
        GIT_SSH_VARIANT: 'ssh',
        PUSH_CHECK_TEST_LOG: log,
        PUSH_CHECK_TEST_STDERR: 'Permission to acme/app.git denied.',
      },
      timeoutMs: 10_000,
    });

    expect(stubRuns(log)[0]).toMatchObject({ ghToken: 'tok-work' });
    expect(JSON.stringify(result)).not.toContain('tok-work');
  });
});

describe.skipIf(!POSIX)('checkPush and gh (posix)', () => {
  it('reports gh ok for a GitHub remote when a pull request is expected', async () => {
    const work = githubRepo();
    const ghLog = join(tempDir('gh-log'), 'gh.log');

    const result = await checkPush({ cwd: work, pr: true, env: ghEnv('ok', ghLog), timeoutMs: 10_000 });

    expect(result).toEqual({ push: 'ok', gh: 'ok', reason: null, remote: 'origin', host: 'github.com' });
    expect(readFileSync(ghLog, 'utf8')).toBe('auth status --active --hostname github.com\n');
  });

  it('asks again without --active when gh does not know the flag', async () => {
    const work = githubRepo();
    const ghLog = join(tempDir('gh-log'), 'gh.log');

    const result = await checkPush({ cwd: work, pr: true, env: ghEnv('old', ghLog), timeoutMs: 10_000 });

    expect(result).toMatchObject({ push: 'ok', gh: 'ok' });
    expect(readFileSync(ghLog, 'utf8')).toBe('auth status --active --hostname github.com\nauth status --hostname github.com\n');
  });

  it('reports gh failed when gh refuses the login, and the push still runs', async () => {
    const work = githubRepo();
    const ghLog = join(tempDir('gh-log'), 'gh.log');

    const result = await checkPush({ cwd: work, pr: true, env: ghEnv('refuse', ghLog), timeoutMs: 10_000 });

    expect(result).toEqual({ push: 'ok', gh: 'failed', reason: null, remote: 'origin', host: 'github.com' });
  });

  it.skipIf(!POSIX)('reports gh as missing, not logged out, when gh cannot be started', async () => {
    const work = githubRepo();

    const result = await checkPush({ cwd: work, pr: true, env: noGhEnv(), timeoutMs: 10_000 });

    expect(result).toEqual({ push: 'ok', gh: 'missing', reason: null, remote: 'origin', host: 'github.com' });
  });

  it('asks gh about the GHE host, and names it in the warning when gh is not logged in', async () => {
    const work = githubRepo('https://acme.ghe.com/acme/app.git');
    const ghLog = join(tempDir('gh-log'), 'gh.log');

    const result = await checkPush({ cwd: work, pr: true, env: ghEnv('refuse', ghLog), timeoutMs: 10_000 });

    expect(result).toEqual({ push: 'ok', gh: 'failed', reason: null, remote: 'origin', host: 'acme.ghe.com' });
    expect(readFileSync(ghLog, 'utf8')).toBe('auth status --active --hostname acme.ghe.com\n');
    expect(pushCheckWarnings(result)).toEqual([
      'Push check: gh is not logged in on acme.ghe.com, so a pull request cannot be opened. Run gh auth login --hostname acme.ghe.com.',
    ]);
  });

  it('reports gh timeout when gh runs past the shared limit', async () => {
    const work = githubRepo();
    const ghLog = join(tempDir('gh-log'), 'gh.log');
    const started = Date.now();
    const before = sleepProcesses();

    const result = await checkPush({ cwd: work, pr: true, env: ghEnv('sleep', ghLog), timeoutMs: 3_000 });

    expect(result).toEqual({ push: 'ok', gh: 'timeout', reason: null, remote: 'origin', host: 'github.com' });
    expect(Date.now() - started).toBeLessThan(8_000);
    // The stand-in execs sleep, so the sleep is the gh process itself: stopping gh must leave no sleep behind.
    expect(await sleepsLeftAfter(before)).toEqual([]);
  });

  it('asks gh about the host an ssh alias reaches, not the alias', async () => {
    const work = commitRepo();
    git(['remote', 'add', 'origin', 'git@github-work:acme/app.git'], work);
    const ghLog = join(tempDir('gh-log'), 'gh.log');
    const sshBin = join(tempDir('ssh'), 'bin');
    mkdirSync(sshBin);
    const ssh = join(sshBin, 'ssh');
    writeFileSync(ssh, '#!/bin/sh\necho "hostname github.com"\n');
    chmodSync(ssh, 0o755);
    const gh = ghEnv('ok', ghLog);

    const result = await checkPush({ cwd: work, pr: true, env: { ...gh, PATH: `${sshBin}${delimiter}${gh.PATH}` }, timeoutMs: 10_000 });

    expect(result).toMatchObject({ gh: 'ok', host: 'github.com' });
    expect(readFileSync(ghLog, 'utf8')).toBe('auth status --active --hostname github.com\n');
  });

  it('reports gh unresolved, and names it in the warning, when an ssh alias of the remote cannot be resolved', async () => {
    const work = commitRepo();
    git(['remote', 'add', 'origin', 'git@github-work:acme/app.git'], work);
    const ghLog = join(tempDir('gh-log'), 'gh.log');
    const sshBin = join(tempDir('ssh'), 'bin');
    mkdirSync(sshBin);
    const ssh = join(sshBin, 'ssh');
    writeFileSync(ssh, '#!/bin/sh\nexit 1\n');
    chmodSync(ssh, 0o755);
    const gh = ghEnv('ok', ghLog);

    const result = await checkPush({ cwd: work, pr: true, env: { ...gh, PATH: `${sshBin}${delimiter}${gh.PATH}` }, timeoutMs: 10_000 });

    expect(result).toMatchObject({ gh: 'unresolved', host: null });
    expect(existsSync(ghLog)).toBe(false);
    expect(pushCheckWarnings(result)).toContain(
      'Push check: the SSH alias of the remote could not be resolved, so gh was not checked and pull request access is unknown.',
    );
  });

  it('does not call gh when no pull request is expected', async () => {
    const work = githubRepo();
    const ghLog = join(tempDir('gh-log'), 'gh.log');

    const result = await checkPush({ cwd: work, pr: false, env: ghEnv('ok', ghLog), timeoutMs: 10_000 });

    expect(result).toMatchObject({ gh: 'skipped' });
    expect(existsSync(ghLog)).toBe(false);
  });

  it('does not call gh for a remote that is not on GitHub', async () => {
    const work = commitRepo();
    git(['remote', 'add', 'origin', bareRepo('local')], work);
    const ghLog = join(tempDir('gh-log'), 'gh.log');

    const result = await checkPush({ cwd: work, pr: true, env: ghEnv('ok', ghLog), timeoutMs: 10_000 });

    expect(result).toMatchObject({ push: 'ok', gh: 'skipped' });
    expect(existsSync(ghLog)).toBe(false);
  });
});

describe('doctorPushCommand when gh cannot be started', () => {
  it.skipIf(!POSIX)('exits 1 with its own gh warning, not the login one, when --pr is given', async () => {
    const work = githubRepo();
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line?: unknown) => {
      lines.push(String(line));
    });
    try {
      const code = await doctorPushCommand({ pr: true }, work, noGhEnv());

      expect(code).toBe(1);
      expect(lines).toEqual([
        'Push check: ok, git push to origin would work.',
        'Push check: gh could not be started, so a pull request cannot be opened. Install the GitHub CLI (gh) and check that it runs.',
      ]);
    } finally {
      log.mockRestore();
    }
  });
});
