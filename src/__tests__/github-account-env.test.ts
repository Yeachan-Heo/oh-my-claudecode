import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  accountToken,
  ensureGithubAccountEnv,
  powershellMayRun,
  readGithubAccount,
  runBounded,
  tokenVariable,
} from '../../scripts/lib/github-account.mjs';

const SESSION_START = join(__dirname, '..', '..', 'scripts', 'session-start.mjs');
const NODE = process.execPath;
const POSIX = process.platform !== 'win32';
const created: string[] = [];

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `omc-github-account-${prefix}-`));
  created.push(dir);
  return dir;
}

function repo(): string {
  const dir = join(tempDir('repo'), 'project');
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', dir]);
  return dir;
}

function setConfig(dir: string, name: string, value: string): void {
  execFileSync('git', ['-C', dir, 'config', '--local', name, value]);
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
  const base: Record<string, string> = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'CLAUDE_CODE_USE_POWERSHELL_TOOL'].includes(name)
        && !name.startsWith('OMC_'),
    ) as [string, string][],
  );
  const stdout = execFileSync(NODE, [SESSION_START], {
    input: JSON.stringify({ cwd, session_id: 'omc-github-account-test', source: 'startup' }),
    encoding: 'utf-8',
    env: {
      ...base,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      CLAUDE_ENV_FILE: envFile,
      GIT_CONFIG_GLOBAL: join(home, 'gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      OMC_UPDATE_REGISTRY_BASE: 'http://127.0.0.1:9',
      ...extra,
    },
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

    const result = sourced(envFile, 'printf %s "$GH_TOKEN"', { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` });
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

    const result = sourced(envFile, 'printf %s "$GH_TOKEN"', {
      ...process.env,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      OMC_FAKE_GH_REFUSE: 'work',
    });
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

    const result = sourced(envFile, 'printf %s "$GH_TOKEN"', {
      ...process.env,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      GH_TOKEN: 'obcy',
    });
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
    expect(stdout).toContain('The PowerShell tool is on, so gh is blocked in this project');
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
    expect(warning).toContain('The PowerShell tool is on, so gh is blocked in this project');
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

  it('accountToken returns the token of the login, and null when gh refuses', async () => {
    const { binDir } = fakeGhBin();
    const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`, GH_TOKEN: 'obcy' };
    expect(await accountToken({ login: 'work', host: 'github.com' }, env)).toBe('tok-work');
    expect(await accountToken({ login: 'work', host: 'github.com' }, { ...env, OMC_FAKE_GH_REFUSE: 'work' })).toBeNull();
  });

  it('tokenVariable: GH_TOKEN for github.com and *.ghe.com, GH_ENTERPRISE_TOKEN otherwise', () => {
    expect(tokenVariable('github.com')).toBe('GH_TOKEN');
    expect(tokenVariable('acme.ghe.com')).toBe('GH_TOKEN');
    expect(tokenVariable('git.example.com')).toBe('GH_ENTERPRISE_TOKEN');
  });

  it('powershellMayRun: off with 0, on with 1, and on win32 by default', () => {
    expect(powershellMayRun({ CLAUDE_CODE_USE_POWERSHELL_TOOL: '0' }, 'win32')).toBe(false);
    expect(powershellMayRun({ CLAUDE_CODE_USE_POWERSHELL_TOOL: '1' }, 'linux')).toBe(true);
    expect(powershellMayRun({}, 'win32')).toBe(true);
    expect(powershellMayRun({}, 'linux')).toBe(false);
  });
});
