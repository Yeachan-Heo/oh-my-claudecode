import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { provisionStandaloneStateLockBridge } from '../installer/index.js';
import {
  accountPassthrough,
  accountSpawnEnv,
  accountToken,
  ensureGithubAccountEnv,
  powershellMayRun,
  readGithubAccount,
  runBounded,
  tokenVariable,
} from '../../scripts/lib/github-account.mjs';
import { copyHookLibDir } from './helpers/hook-lib.js';

const REPO_ROOT = join(__dirname, '..', '..');
const SESSION_START = join(REPO_ROOT, 'scripts', 'session-start.mjs');
const TEMPLATE = join(REPO_ROOT, 'templates', 'hooks', 'session-start.mjs');
const NODE = process.execPath;
const POSIX = process.platform !== 'win32';
const created: string[] = [];

// The variables that point git at another repository or config. A test must not read or write the developer's own repository through them.
const GIT_LOCATION_VARIABLES = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_CONFIG'];

// Variables a test must not inherit: GitHub tokens, the PowerShell switch, OMC settings, the git and pager settings that
// change what git or a shell waits for or prints, and the git location variables.
const CLEARED_VARIABLES = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'CLAUDE_CODE_USE_POWERSHELL_TOOL',
  'GIT_TERMINAL_PROMPT',
  'GIT_PAGER',
  'PAGER',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  ...GIT_LOCATION_VARIABLES,
];

// The in-process calls read git with process.env, not with testEnv(), so the git location variables are removed from it for the file.
const savedGitLocation: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const name of GIT_LOCATION_VARIABLES) {
    savedGitLocation[name] = process.env[name];
    delete process.env[name];
  }
});

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
  for (const name of GIT_LOCATION_VARIABLES) {
    if (savedGitLocation[name] === undefined) delete process.env[name];
    else process.env[name] = savedGitLocation[name];
  }
});

// The environment of a test: the developer's own environment minus CLEARED_VARIABLES and OMC_ settings, plus `extra`.
function testEnv(extra: Record<string, string> = {}): Record<string, string> {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !CLEARED_VARIABLES.includes(name) && !name.startsWith('OMC_')) as [string, string][],
  );
  return { ...base, ...extra };
}

function tempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), `omc-github-account-${prefix}-`)));
  created.push(dir);
  return dir;
}

function repo(): string {
  const dir = join(tempDir('repo'), 'project');
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', dir], { env: testEnv() });
  return dir;
}

function setConfig(dir: string, name: string, value: string): void {
  execFileSync('git', ['-C', dir, 'config', '--local', name, value], { env: testEnv() });
}

// A gh stand-in. `auth token --user work` prints tok-work, `auth token` without --user prints tok-home (the default account),
// and OMC_FAKE_GH_REFUSE=work makes the login for work fail. Every call is appended to the log, so a test can see whether gh ran.
function fakeGhBin(): { binDir: string; log: string } {
  const root = tempDir('gh');
  const binDir = join(root, 'bin');
  mkdirSync(binDir);
  const log = join(root, 'gh.log');
  const script = `#!/bin/sh
echo "$*" >> '${log}'
user=''
prev=''
for arg in "$@"; do
  if [ "$prev" = '--user' ]; then user="$arg"; fi
  prev="$arg"
done
if [ "$1" = auth ] && [ "$2" = token ]; then
  if [ "$user" = work ]; then
    if [ "$OMC_FAKE_GH_REFUSE" = work ]; then echo 'no oauth token for work' >&2; exit 1; fi
    printf tok-work
    exit 0
  fi
  if [ -z "$user" ]; then printf tok-home; exit 0; fi
fi
echo "unexpected: $*" >&2
exit 1
`;
  const gh = join(binDir, 'gh');
  writeFileSync(gh, script);
  chmodSync(gh, 0o755);
  return { binDir, log };
}

// A stand-in program `name` in its own directory: a shell script that runs `body`.
function fakeBin(name: string, body: string): string {
  const binDir = join(tempDir('bin'), 'bin');
  mkdirSync(binDir);
  const file = join(binDir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return binDir;
}

// Runs `fn` with `dir` first in PATH, so the git calls inside `fn` reach the stand-in.
function withPathFirst<T>(dir: string, fn: () => T): T {
  const saved = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${saved ?? ''}`;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.PATH;
    else process.env.PATH = saved;
  }
}

// Runs `fn` with `dir` as the whole PATH, so no git is found.
function withPathOnly<T>(dir: string, fn: () => T): T {
  const saved = process.env.PATH;
  process.env.PATH = dir;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.PATH;
    else process.env.PATH = saved;
  }
}

interface HookRun {
  stdout: string;
  envFile: string;
  home: string;
}

// Starts a session in `cwd` the way Claude Code does: the hook reads the JSON on stdin and writes CLAUDE_ENV_FILE.
// The environment is cut down to what the test sets, so the developer's GitHub tokens, PowerShell switch and global git config stay out.
function runSessionStart(cwd: string, binDir: string, extra: Record<string, string> = {}): HookRun {
  const home = tempDir('home');
  const envFile = join(home, 'claude-env');
  const stdout = execFileSync(NODE, [SESSION_START], {
    input: JSON.stringify({ cwd, session_id: 'omc-github-account-test', source: 'startup' }),
    encoding: 'utf-8',
    env: testEnv({
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      CLAUDE_ENV_FILE: envFile,
      GIT_CONFIG_GLOBAL: join(home, 'gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      OMC_UPDATE_REGISTRY_BASE: 'http://127.0.0.1:9',
      ...extra,
    }),
    timeout: 60_000,
  });
  return { stdout, envFile, home };
}

// Runs a command the way the Bash tool does: the env file is sourced first.
function sourced(envFile: string, command: string, env: Record<string, string>) {
  return spawnSync('bash', ['-c', `. "${envFile}"; ${command}`], { encoding: 'utf-8', env, timeout: 30_000 });
}

describe.skipIf(!POSIX)('session start and the GitHub account of a project (posix)', () => {
  it('a project with a work account makes the sourced GH_TOKEN the account token', () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'work');
    setConfig(cwd, 'omc.githubHost', 'github.com');
    const { binDir } = fakeGhBin();
    const { envFile } = runSessionStart(cwd, binDir);

    const result = sourced(envFile, 'printf %s "$GH_TOKEN"', testEnv({ PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` }));
    expect(result.stdout).toBe('tok-work');
  });

  it('the token is in neither the env file, the git config nor the hook output', () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'work');
    setConfig(cwd, 'omc.githubHost', 'github.com');
    const { binDir } = fakeGhBin();
    const { stdout, envFile } = runSessionStart(cwd, binDir);

    expect(readFileSync(envFile, 'utf-8')).not.toContain('tok-work');
    expect(readFileSync(join(cwd, '.git', 'config'), 'utf-8')).not.toContain('tok-work');
    expect(stdout).not.toContain('tok-work');
  });

  it('a refused login leaves GH_TOKEN unavailable, prints the warning and never falls back to the default account', () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'work');
    setConfig(cwd, 'omc.githubHost', 'github.com');
    const { binDir } = fakeGhBin();
    const { envFile } = runSessionStart(cwd, binDir);

    const result = sourced(envFile, 'printf %s "$GH_TOKEN"', testEnv({
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      OMC_FAKE_GH_REFUSE: 'work',
    }));
    expect(result.stdout).toBe('omc-account-unavailable');
    expect(result.stderr).toContain('OMC: GitHub account work is not available in gh');
    expect(result.stdout + result.stderr).not.toContain('tok-home');
  });

  it('a GH_TOKEN the user exports does not change the account token', () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'work');
    setConfig(cwd, 'omc.githubHost', 'github.com');
    const { binDir } = fakeGhBin();
    const { envFile } = runSessionStart(cwd, binDir);

    const result = sourced(envFile, 'printf %s "$GH_TOKEN"', testEnv({
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      GH_TOKEN: 'obcy',
    }));
    expect(result.stdout).toBe('tok-work');
  });

  it('with the PowerShell tool on, every line is a plain assignment and GH_TOKEN is the unavailable value', () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'work');
    setConfig(cwd, 'omc.githubHost', 'github.com');
    const { binDir } = fakeGhBin();
    const { stdout, envFile } = runSessionStart(cwd, binDir, { CLAUDE_CODE_USE_POWERSHELL_TOOL: '1' });

    const lines = readFileSync(envFile, 'utf-8').split('\n').filter((line) => line !== '');
    for (const line of lines) expect(line).toMatch(/^export [A-Z_]+=('')?[^ ;&|$`()]*$/);
    expect(lines).toContain('export GH_TOKEN=omc-account-unavailable');
    expect(stdout).toContain('The PowerShell tool is on: OMC wrote a plain GH_TOKEN line');
  });

  it('a project without an account changes no file and calls no gh', () => {
    const cwd = repo();
    const { binDir, log } = fakeGhBin();
    const { envFile } = runSessionStart(cwd, binDir);

    expect(readFileSync(envFile, 'utf-8')).not.toContain('omc-account-unavailable');
    expect(readFileSync(envFile, 'utf-8')).not.toContain('gh auth token');
    expect(existsSync(log)).toBe(false);
  });

  it('a login with shell syntax is invalid: nothing runs, no file is created, and gh is blocked', () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'a;touch PWN');
    setConfig(cwd, 'omc.githubHost', 'github.com');
    const { binDir, log } = fakeGhBin();
    const { stdout, envFile } = runSessionStart(cwd, binDir);

    expect(existsSync(join(cwd, 'PWN'))).toBe(false);
    expect(existsSync(log)).toBe(false);
    expect(readFileSync(envFile, 'utf-8')).toContain('export GH_TOKEN=omc-account-unavailable');
    expect(readFileSync(envFile, 'utf-8')).not.toContain('if _omc_gh');
    expect(stdout).toContain('the GitHub account of this project is not valid');
  });

  it('a second session start leaves the env file as it was', () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'work');
    setConfig(cwd, 'omc.githubHost', 'github.com');
    const { binDir } = fakeGhBin();
    const first = runSessionStart(cwd, binDir);
    const once = readFileSync(first.envFile, 'utf-8');
    runSessionStart(cwd, binDir, { CLAUDE_ENV_FILE: first.envFile });

    expect(readFileSync(first.envFile, 'utf-8')).toBe(once);
  });
});

describe.skipIf(!POSIX)('templates/hooks/session-start.mjs and the GitHub account of a project (posix)', () => {
  let layout = '';

  beforeAll(() => {
    // The layout the installer writes: hooks/session-start.mjs beside hooks/lib.
    layout = tempDir('template');
    mkdirSync(join(layout, 'hooks'));
    copyHookLibDir(join(layout, 'hooks', 'lib'));
    copyFileSync(TEMPLATE, join(layout, 'hooks', 'session-start.mjs'));
    provisionStandaloneStateLockBridge(REPO_ROOT, join(layout, 'hooks', 'lib', 'state-lock.mjs'));
  });

  function runTemplate(cwd: string, binDir: string, home: string, envFile: string) {
    return spawnSync(NODE, [join(layout, 'hooks', 'session-start.mjs')], {
      input: JSON.stringify({ cwd, session_id: 'omc-github-account-template', source: 'startup' }),
      encoding: 'utf-8',
      env: testEnv({
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        CLAUDE_ENV_FILE: envFile,
        GIT_CONFIG_GLOBAL: join(home, 'gitconfig'),
        GIT_CONFIG_NOSYSTEM: '1',
        OMC_NOTIFY: '0',
        OMC_UPDATE_REGISTRY_BASE: 'http://127.0.0.1:9',
      }),
      timeout: 60_000,
    });
  }

  it('a project with an account writes the line the sourced GH_TOKEN reads', () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'work');
    setConfig(cwd, 'omc.githubHost', 'github.com');
    const home = tempDir('home');
    const envFile = join(home, 'claude-env');
    const { binDir } = fakeGhBin();
    const result = runTemplate(cwd, binDir, home, envFile);

    expect(result.status).toBe(0);
    expect(readFileSync(envFile, 'utf-8')).toContain('if _omc_gh=$(env -u GH_TOKEN');
    const token = sourced(envFile, 'printf %s "$GH_TOKEN"', testEnv({ PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` }));
    expect(token.stdout).toBe('tok-work');
  });

  it('a repository at HOME, which is no workspace, gets its account too', () => {
    // HOME itself is the repository: validateCwd stops at HOME, so the hook takes the no-workspace branch.
    const home = tempDir('home-repo');
    execFileSync('git', ['init', '-q', home], { env: testEnv() });
    setConfig(home, 'omc.githubAccount', 'work');
    setConfig(home, 'omc.githubHost', 'github.com');
    const envFile = join(tempDir('env'), 'claude-env');
    const { binDir } = fakeGhBin();
    const result = runTemplate(home, binDir, home, envFile);

    expect(result.status).toBe(0);
    const token = sourced(envFile, 'printf %s "$GH_TOKEN"', testEnv({ PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` }));
    expect(token.stdout).toBe('tok-work');
  });
});

describe.skipIf(!POSIX)('ensureGithubAccountEnv with a git that fails (posix)', () => {
  it('a git call past its limit leaves the env file as it is and warns', () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'work');
    setConfig(cwd, 'omc.githubHost', 'github.com');
    const envFile = join(tempDir('env'), 'claude-env');
    writeFileSync(envFile, 'export GIT_PAGER=cat\nexport GH_TOKEN=omc-account-unavailable\n');
    const hanging = fakeBin('git', 'exec sleep 30');

    const started = Date.now();
    const warning = withPathFirst(hanging, () => ensureGithubAccountEnv(envFile, cwd, {}, 'linux'));
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(warning).toContain('could not be read from git config');
    expect(readFileSync(envFile, 'utf-8')).toBe('export GIT_PAGER=cat\nexport GH_TOKEN=omc-account-unavailable\n');
  }, 15_000);

  it('a git failure other than "no key" leaves the env file as it is and warns', () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'work');
    setConfig(cwd, 'omc.githubHost', 'github.com');
    const envFile = join(tempDir('env'), 'claude-env');
    writeFileSync(envFile, 'export GH_TOKEN=omc-account-unavailable\n');
    const failing = fakeBin('git', 'echo "fatal: broken config" >&2\nexit 3');

    const warning = withPathFirst(failing, () => ensureGithubAccountEnv(envFile, cwd, {}, 'linux'));
    expect(warning).toContain('could not be read from git config');
    expect(warning).toContain('may use the default account');
    expect(readFileSync(envFile, 'utf-8')).toBe('export GH_TOKEN=omc-account-unavailable\n');
  });

  it('a machine without git on PATH leaves the env file as it is and says nothing', () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'work');
    setConfig(cwd, 'omc.githubHost', 'github.com');
    const envFile = join(tempDir('env'), 'claude-env');
    writeFileSync(envFile, 'export GIT_PAGER=cat\n');
    const before = statSync(envFile).mtimeMs;
    const noGit = join(tempDir('no-git'), 'bin');
    mkdirSync(noGit);

    expect(withPathOnly(noGit, () => ensureGithubAccountEnv(envFile, cwd, {}, 'linux'))).toBe('');
    expect(readFileSync(envFile, 'utf-8')).toBe('export GIT_PAGER=cat\n');
    expect(statSync(envFile).mtimeMs).toBe(before);
  });
});

describe('ensureGithubAccountEnv', () => {
  it('without an account returns an empty warning and leaves the file byte for byte and in time', () => {
    const cwd = repo();
    const envFile = join(tempDir('env'), 'claude-env');
    writeFileSync(envFile, 'export GIT_PAGER=cat\n');
    const before = statSync(envFile).mtimeMs;

    expect(ensureGithubAccountEnv(envFile, cwd, {}, 'linux')).toBe('');
    expect(readFileSync(envFile, 'utf-8')).toBe('export GIT_PAGER=cat\n');
    expect(statSync(envFile).mtimeMs).toBe(before);
  });

  it('a directory outside a repository has no account: no warning and no file', () => {
    const dir = tempDir('plain');
    const envFile = join(tempDir('env'), 'claude-env');

    expect(ensureGithubAccountEnv(envFile, dir, {}, 'linux')).toBe('');
    expect(existsSync(envFile)).toBe(false);
  });

  it('an account with no CLAUDE_ENV_FILE to write to gets a warning', () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'work');
    setConfig(cwd, 'omc.githubHost', 'github.com');

    expect(ensureGithubAccountEnv(undefined, cwd, {}, 'linux')).toContain('CLAUDE_ENV_FILE is not set');
  });

  it('removes its own earlier lines when the project no longer has an account', () => {
    const cwd = repo();
    const envFile = join(tempDir('env'), 'claude-env');
    writeFileSync(envFile, 'export GIT_PAGER=cat\nexport GH_TOKEN=omc-account-unavailable\n');

    ensureGithubAccountEnv(envFile, cwd, {}, 'linux');
    expect(readFileSync(envFile, 'utf-8')).toBe('export GIT_PAGER=cat\n');
  });

  it('writes the bash command line when the PowerShell tool is off', () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'work');
    setConfig(cwd, 'omc.githubHost', 'github.com');
    const envFile = join(tempDir('env'), 'claude-env');

    const warning = ensureGithubAccountEnv(envFile, cwd, { CLAUDE_CODE_USE_POWERSHELL_TOOL: '0' }, 'win32');
    const text = readFileSync(envFile, 'utf-8');
    expect(warning).toBe('');
    expect(text).toContain('if _omc_gh=$(env -u GH_TOKEN -u GITHUB_TOKEN -u GH_ENTERPRISE_TOKEN -u GITHUB_ENTERPRISE_TOKEN gh auth token --hostname github.com --user work 2>/dev/null)');
    expect(text).not.toContain('tok-work');
  });

  it('on win32 with the PowerShell tool on by default, writes the plain line and the warning', () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'work');
    setConfig(cwd, 'omc.githubHost', 'github.com');
    const envFile = join(tempDir('env'), 'claude-env');

    const warning = ensureGithubAccountEnv(envFile, cwd, {}, 'win32');
    expect(readFileSync(envFile, 'utf-8')).toBe('export GH_TOKEN=omc-account-unavailable\n');
    expect(warning).toContain('The PowerShell tool is on: OMC wrote a plain GH_TOKEN line');
  });

  it('a GHE host gets its own token variable', () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'work');
    setConfig(cwd, 'omc.githubHost', 'git.example.com');
    const envFile = join(tempDir('env'), 'claude-env');

    ensureGithubAccountEnv(envFile, cwd, { CLAUDE_CODE_USE_POWERSHELL_TOOL: '1' }, 'linux');
    expect(readFileSync(envFile, 'utf-8')).toBe('export GH_ENTERPRISE_TOKEN=omc-account-unavailable\n');
  });
});

describe('github-account lib', () => {
  it('readGithubAccount: null without config, the pair when valid, invalid when malformed', () => {
    const cwd = repo();
    expect(readGithubAccount(cwd)).toBeNull();

    setConfig(cwd, 'omc.githubAccount', 'work');
    setConfig(cwd, 'omc.githubHost', 'github.com');
    expect(readGithubAccount(cwd)).toEqual({ login: 'work', host: 'github.com' });

    setConfig(cwd, 'omc.githubHost', 'github.com;rm');
    expect(readGithubAccount(cwd)).toEqual({ invalid: true });
  });

  it('readGithubAccount: the host is in lower case', () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'work');
    setConfig(cwd, 'omc.githubHost', 'GitHub.com');
    expect(readGithubAccount(cwd)).toEqual({ login: 'work', host: 'github.com' });
  });

  it('readGithubAccount: a login over 39 characters is invalid', () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'a'.repeat(40));
    setConfig(cwd, 'omc.githubHost', 'github.com');
    expect(readGithubAccount(cwd)).toEqual({ invalid: true });
  });

  it('runBounded kills a process past its limit and resolves timedOut without waiting', async () => {
    const started = Date.now();
    const result = await runBounded(NODE, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 300 });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('runBounded resolves code null when the program cannot start', async () => {
    const result = await runBounded('omc-no-such-program-for-test', [], { timeoutMs: 5_000 });
    expect(result).toMatchObject({ code: null, timedOut: false });
  });

  it.skipIf(!POSIX)('accountToken returns the token of the login, and null when gh refuses', async () => {
    const { binDir } = fakeGhBin();
    const env = testEnv({ PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`, GH_TOKEN: 'obcy' });
    expect(await accountToken({ login: 'work', host: 'github.com' }, env)).toBe('tok-work');
    expect(await accountToken({ login: 'work', host: 'github.com' }, { ...env, OMC_FAKE_GH_REFUSE: 'work' })).toBeNull();
  });

  it('tokenVariable: GH_TOKEN for github.com and *.ghe.com, GH_ENTERPRISE_TOKEN otherwise', () => {
    expect(tokenVariable('github.com')).toBe('GH_TOKEN');
    expect(tokenVariable('acme.ghe.com')).toBe('GH_TOKEN');
    expect(tokenVariable('git.example.com')).toBe('GH_ENTERPRISE_TOKEN');
  });

  it('powershellMayRun: 1, true, yes and on turn it on; 0, false, no and off turn it off, in any case', () => {
    for (const value of ['1', 'true', 'YES', ' On ']) expect(powershellMayRun({ CLAUDE_CODE_USE_POWERSHELL_TOOL: value }, 'linux')).toBe(true);
    for (const value of ['0', 'False', 'no', 'OFF']) expect(powershellMayRun({ CLAUDE_CODE_USE_POWERSHELL_TOOL: value }, 'win32')).toBe(false);
    expect(powershellMayRun({}, 'win32')).toBe(true);
    expect(powershellMayRun({}, 'linux')).toBe(false);
  });
});

describe('accountPassthrough', () => {
  it('passes the set addresses and directories of the account, never a token', () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'work');
    setConfig(cwd, 'omc.githubHost', 'github.com');
    const env = {
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      XDG_RUNTIME_DIR: '/run/user/1000',
      XDG_CONFIG_HOME: '/home/u/.config',
      GH_CONFIG_DIR: '/home/u/.config/gh',
      GH_TOKEN: 'secret',
      PATH: '/usr/bin',
    };

    expect(accountPassthrough(cwd, env)).toEqual({
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      XDG_RUNTIME_DIR: '/run/user/1000',
      XDG_CONFIG_HOME: '/home/u/.config',
      GH_CONFIG_DIR: '/home/u/.config/gh',
    });
  });

  it('passes only the variables that are set', () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'work');
    setConfig(cwd, 'omc.githubHost', 'github.com');

    expect(accountPassthrough(cwd, { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x', XDG_CONFIG_HOME: '' })).toEqual({
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x',
    });
  });

  it('passes APPDATA, where gh on Windows keeps its login', () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'work');
    setConfig(cwd, 'omc.githubHost', 'github.com');

    expect(accountPassthrough(cwd, { APPDATA: 'C:\\Users\\u\\AppData\\Roaming', GH_TOKEN: 'secret' })).toEqual({
      APPDATA: 'C:\\Users\\u\\AppData\\Roaming',
    });
  });

  it('is empty for a project without an account', () => {
    const env = { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x', XDG_RUNTIME_DIR: '/run/user/1000' };

    expect(accountPassthrough(repo(), env)).toEqual({});
    expect(accountPassthrough(tempDir('plain'), env)).toEqual({});
  });

  it('is empty when git cannot read the account', () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'work');
    setConfig(cwd, 'omc.githubHost', 'github.com');
    const gitBin = fakeBin('git', 'exit 2');

    expect(withPathOnly(gitBin, () => accountPassthrough(cwd, { XDG_RUNTIME_DIR: '/run/user/1000' }))).toEqual({});
  });
});

describe.skipIf(!POSIX)('accountSpawnEnv (posix)', () => {
  function assignedRepo(host = 'github.com'): string {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'work');
    setConfig(cwd, 'omc.githubHost', host);
    return cwd;
  }

  function ghEnv(binDir: string, extra: Record<string, string> = {}): Record<string, string> {
    return testEnv({ PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`, ...extra });
  }

  it('a project without an account gets {} and no gh call', async () => {
    const { binDir, log } = fakeGhBin();

    expect(await accountSpawnEnv(repo(), ghEnv(binDir), 3000)).toEqual({});
    expect(existsSync(log)).toBe(false);
  });

  it('the account token goes in the variable of its host', async () => {
    const { binDir } = fakeGhBin();

    expect(await accountSpawnEnv(assignedRepo(), ghEnv(binDir), 3000)).toEqual({ GH_TOKEN: 'tok-work' });
    expect(await accountSpawnEnv(assignedRepo('git.example.com'), ghEnv(binDir), 3000)).toEqual({ GH_ENTERPRISE_TOKEN: 'tok-work' });
  });

  it('a refused login gives the unavailable value, never the default account token', async () => {
    const { binDir } = fakeGhBin();

    expect(await accountSpawnEnv(assignedRepo(), ghEnv(binDir, { OMC_FAKE_GH_REFUSE: 'work' }), 3000)).toEqual({
      GH_TOKEN: 'omc-account-unavailable',
    });
  });

  it('gh that runs past the limit gives the unavailable value in time', async () => {
    const binDir = fakeBin('gh', 'sleep 30');
    const started = Date.now();

    expect(await accountSpawnEnv(assignedRepo(), ghEnv(binDir), 300)).toEqual({ GH_TOKEN: 'omc-account-unavailable' });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('an invalid account gives the unavailable value in both variables, with no gh call', async () => {
    const cwd = repo();
    setConfig(cwd, 'omc.githubAccount', 'a;touch PWN');
    setConfig(cwd, 'omc.githubHost', 'github.com');
    const { binDir, log } = fakeGhBin();

    expect(await accountSpawnEnv(cwd, ghEnv(binDir), 3000)).toEqual({
      GH_TOKEN: 'omc-account-unavailable',
      GH_ENTERPRISE_TOKEN: 'omc-account-unavailable',
    });
    expect(existsSync(log)).toBe(false);
  });

  it('an account git cannot read gives the unavailable value in both variables, never the default account, with no gh call', async () => {
    const cwd = assignedRepo();
    const { binDir, log } = fakeGhBin();
    const gitBin = fakeBin('git', 'exit 2');

    // accountSpawnEnv reads git before its first await, so the PATH of the stand-in is in place for that read.
    expect(await withPathOnly(gitBin, () => accountSpawnEnv(cwd, ghEnv(binDir), 3000))).toEqual({
      GH_TOKEN: 'omc-account-unavailable',
      GH_ENTERPRISE_TOKEN: 'omc-account-unavailable',
    });
    expect(existsSync(log)).toBe(false);
  });

  it('a git read that fails gives one stderr line that the worker gets no gh token, without the account', async () => {
    const cwd = assignedRepo();
    const { binDir } = fakeGhBin();
    const gitBin = fakeBin('git', 'exit 2');
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    try {
      await withPathOnly(gitBin, () => accountSpawnEnv(cwd, ghEnv(binDir), 3000));
    } finally {
      spy.mockRestore();
    }

    const lines = written.join('').split('\n').filter((line) => line !== '');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('could not be read from git config');
    expect(lines[0]).toContain('this worker gets no gh token');
    expect(lines[0]).not.toMatch(/\bwork\b|github\.com/);
  });
});
