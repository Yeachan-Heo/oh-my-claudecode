/**
 * `omc github-account set|show|clear` against real git repositories. A fake `gh` (token tok-<login> for --user work or alice,
 * tok-home without --user) and a fake `ssh -G` sit first on PATH; the global git config is a temporary file. Nothing reaches a real
 * GitHub account. POSIX only: the fakes are shell scripts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { teamOmcRoot } from '../../../team/state-paths.js';
import { githubAccountClearCommand, githubAccountSetCommand, githubAccountShowCommand } from '../github-account.js';

// homedir() is replaced only when a test sets it: on POSIX it equals $HOME by default, so a test needs another value to tell them apart.
const osMock = vi.hoisted(() => ({ homedir: undefined as string | undefined }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => osMock.homedir ?? actual.homedir() };
});

const FAKE_GH = `#!/bin/sh
if [ -n "\${FAKE_GH_LOG:-}" ]; then echo "$*" >> "\${FAKE_GH_LOG}"; fi
if [ "$1" = "--version" ]; then echo "gh version \${FAKE_GH_VERSION:-2.45.0} (2024-01-01)"; exit 0; fi
if [ "$1" != "auth" ] || [ "$2" != "token" ]; then exit 2; fi
user=""
while [ $# -gt 0 ]; do if [ "$1" = "--user" ]; then user="$2"; fi; shift; done
if [ -z "$user" ]; then printf 'tok-home\\n'; exit 0; fi
if { [ "$user" = "work" ] || [ "$user" = "alice" ]; } && [ -z "$FAKE_GH_REFUSE" ]; then printf 'tok-%s\\n' "$user"; exit 0; fi
exit 1
`;

// Stands in for git: a probe of the omc keys (--get-regexp) fails while FAKE_GIT_FAIL is set, and an --unset-all of the key named in
// FAKE_GIT_FAIL_UNSET fails; every other call runs the real git.
const fakeGit = (realGit: string): string => `#!/bin/sh
case " $* " in
  *" --get-regexp "*) if [ -n "$FAKE_GIT_FAIL" ]; then echo 'fatal: simulated failure' >&2; exit 2; fi ;;
  *" --unset-all "*)
    if [ -n "\${FAKE_GIT_FAIL_UNSET:-}" ]; then
      case "$*" in *"\${FAKE_GIT_FAIL_UNSET}"*) echo 'fatal: simulated failure' >&2; exit 2 ;; esac
    fi ;;
esac
exec '${realGit}' "$@"
`;

const UNREADABLE =
  'The GitHub account of this project could not be read from git config (git failed or took longer than 2 s).';

const FAKE_SSH = `#!/bin/sh
if [ "$1" = "-G" ] && [ "$2" = "gh-alias" ]; then echo "hostname github.com"; exit 0; fi
if [ "$1" = "-G" ]; then echo "hostname $2"; exit 0; fi
exit 1
`;

const ENV_NAMES = [
  'PATH',
  'HOME',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GH_TOKEN',
  'CLAUDE_CODE_USE_POWERSHELL_TOOL',
  'FAKE_GH_REFUSE',
  'FAKE_GH_VERSION',
  'FAKE_GH_LOG',
  'FAKE_GIT_FAIL',
  'FAKE_GIT_FAIL_UNSET',
  'NETRC',
];

const WINDOWS = process.platform === 'win32';
// Upper bound for every git call of a test, so a hung subprocess fails the test instead of stalling the run.
const CMD_TIMEOUT_MS = 20_000;

let root: string;
let repo: string;
let globalConfig: string;
let saved: Record<string, string | undefined>;
let out: string[];
let err: string[];

function gitIn(cwd: string, args: string[], input?: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    input,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    timeout: CMD_TIMEOUT_MS,
  });
}

/** The whole local config as git prints it: a change to any key or remote makes the two readings differ. */
function localConfig(): string {
  return gitIn(repo, ['config', '--local', '--list']);
}

function remoteUrls(name: string): string[] {
  return gitIn(repo, ['remote', 'get-url', '--push', '--all', name]).split('\n').filter(Boolean);
}

function pushOf(name: string): string {
  return remoteUrls(name)[0] ?? '';
}

function setRemote(name: string, url: string): void {
  const exists = spawnSync('git', ['remote', 'get-url', name], { cwd: repo, timeout: CMD_TIMEOUT_MS }).status === 0;
  if (exists) gitIn(repo, ['remote', 'set-url', name, url]);
  else gitIn(repo, ['remote', 'add', name, url]);
}

function writeTeamWithPrFlow(cwd: string = repo): void {
  const dir = join(teamOmcRoot(cwd), 'state', 'team', 'alpha');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ name: 'alpha', pr_flow_base_branch: 'main' }));
}

/** The git credential answer for github.com in cwd, or the failure (stdout and status) when the helper refuses. */
function credentialFill(cwd: string, extraEnv: Record<string, string> = {}): { status: number | null; stdout: string } {
  const result = spawnSync('git', ['credential', 'fill'], {
    cwd,
    encoding: 'utf8',
    input: 'protocol=https\nhost=github.com\n\n',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...extraEnv },
    timeout: CMD_TIMEOUT_MS,
  });
  return { status: result.status, stdout: result.stdout };
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));
  root = mkdtempSync(join(tmpdir(), 'omc-github-account-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(join(bin, 'gh'), FAKE_GH);
  writeFileSync(join(bin, 'ssh'), FAKE_SSH);
  writeFileSync(join(bin, 'git'), fakeGit(realGit));
  chmodSync(join(bin, 'gh'), 0o755);
  chmodSync(join(bin, 'ssh'), 0o755);
  chmodSync(join(bin, 'git'), 0o755);
  globalConfig = join(root, 'gitconfig');
  writeFileSync(globalConfig, '');
  process.env.PATH = `${bin}${delimiter}${saved.PATH ?? ''}`;
  process.env.HOME = join(root, 'home');
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  delete process.env.GH_TOKEN;
  delete process.env.GIT_ASKPASS;
  delete process.env.SSH_ASKPASS;
  delete process.env.CLAUDE_CODE_USE_POWERSHELL_TOOL;
  delete process.env.FAKE_GH_REFUSE;
  delete process.env.FAKE_GH_VERSION;
  delete process.env.FAKE_GH_LOG;
  delete process.env.FAKE_GIT_FAIL;
  delete process.env.FAKE_GIT_FAIL_UNSET;
  delete process.env.NETRC;
  osMock.homedir = undefined;

  repo = join(root, 'repo');
  mkdirSync(repo);
  gitIn(repo, ['init', '-q']);
  setRemote('origin', 'https://github.com/o/r.git');

  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    err.push(args.join(' '));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  osMock.homedir = undefined;
  for (const name of ENV_NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(WINDOWS)('omc github-account set', () => {
  it('writes the account, the helper and the HTTPS rewrite rules, and never the token', async () => {
    const code = await githubAccountSetCommand('work', 'github.com', repo);

    expect(code).toBe(0);
    expect(out.join('\n')).toContain('This project now uses the GitHub account work on github.com, in every worktree of this clone.');
    expect(gitIn(repo, ['config', '--local', '--get', 'omc.githubAccount']).trim()).toBe('work');
    expect(gitIn(repo, ['config', '--local', '--get', 'omc.githubHost']).trim()).toBe('github.com');
    const rewrites = gitIn(repo, ['config', '--local', '--get-all', 'url.https://github.com/.pushInsteadOf']).split('\n');
    expect(rewrites).toEqual(expect.arrayContaining(['git@github.com:', 'ssh://git@github.com/']));
    expect(readFileSync(join(repo, '.git', 'config'), 'utf8')).not.toContain('tok-work');
  });

  it('makes git credential fill answer tok-work in the clone and in its worktree', async () => {
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    gitIn(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-q', '-m', 'init']);
    const worktree = join(root, 'wt');
    gitIn(repo, ['worktree', 'add', '-q', '-b', 'side', worktree]);

    expect(credentialFill(repo).stdout).toContain('password=tok-work');
    expect(credentialFill(worktree).stdout).toContain('password=tok-work');
  });

  it('keeps tok-work when a foreign GH_TOKEN is in the environment', async () => {
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    process.env.GH_TOKEN = 'foreign';

    expect(credentialFill(repo).stdout).toContain('password=tok-work');
  });

  it('refuses without a login for the account, and changes nothing', async () => {
    process.env.FAKE_GH_REFUSE = '1';
    const before = localConfig();

    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(1);
    expect(err.join('\n')).toContain('gh has no login for work on github.com. Run: gh auth login --hostname github.com. Nothing was changed.');
    expect(localConfig()).toBe(before);
  });

  it('refuses gh older than 2.40', async () => {
    process.env.FAKE_GH_VERSION = '2.39.0';
    const before = localConfig();

    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(1);
    expect(err.join('\n')).toContain('gh 2.40 or later is required.');
    expect(localConfig()).toBe(before);
  });

  it('refuses when git fails to read the config, before any write', async () => {
    const before = localConfig();
    process.env.FAKE_GIT_FAIL = '1';

    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(1);
    expect(err.join('\n')).toContain(`${UNREADABLE} Nothing was changed.`);
    expect(localConfig()).toBe(before);
  });

  it('keeps the account already set when git fails to read the config', async () => {
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    const before = localConfig();
    process.env.FAKE_GIT_FAIL = '1';

    expect(await githubAccountSetCommand('alice', 'github.com', repo)).toBe(1);
    expect(localConfig()).toBe(before);
    delete process.env.FAKE_GIT_FAIL;
    expect(gitIn(repo, ['config', '--local', '--get', 'omc.githubAccount']).trim()).toBe('work');
  });

  it('refuses while a team with the pull request flow exists, and changes nothing', async () => {
    writeTeamWithPrFlow();
    const before = localConfig();

    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(1);
    expect(err.join('\n')).toContain('Team alpha is running with the pull request flow. Shut it down first. Nothing was changed.');
    expect(localConfig()).toBe(before);
  });

  it('refuses a team with the pull request flow in another worktree of the clone', async () => {
    gitIn(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-q', '-m', 'init']);
    const worktree = join(root, 'wt');
    gitIn(repo, ['worktree', 'add', '-q', '-b', 'side', worktree]);
    writeTeamWithPrFlow(worktree);
    const before = localConfig();

    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(1);
    expect(err.join('\n')).toContain('Team alpha is running with the pull request flow');
    expect(localConfig()).toBe(before);
  });

  it('names the account in the PowerShell warning', async () => {
    process.env.CLAUDE_CODE_USE_POWERSHELL_TOOL = '1';

    expect(await githubAccountSetCommand('alice', 'github.com', repo)).toBe(0);
    expect(out.join('\n')).toContain('git push uses account alice.');
    expect(out.join('\n')).not.toContain('account work');
  });

  it('stores the host in lower case', async () => {
    expect(await githubAccountSetCommand('work', 'GitHub.COM', repo)).toBe(0);

    expect(gitIn(repo, ['config', '--local', '--get', 'omc.githubHost']).trim()).toBe('github.com');
    expect(out.join('\n')).toContain('on github.com, in every worktree of this clone.');
    expect(gitIn(repo, ['config', '--local', '--get-all', 'url.https://github.com/.pushInsteadOf'])).toContain('git@github.com:');
  });

  it('refuses a credential helper that OMC did not write, and changes nothing', async () => {
    gitIn(repo, ['config', '--local', '--add', 'credential.https://github.com.helper', '!foreign-helper']);
    const before = localConfig();

    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(1);
    expect(err.join('\n')).toContain('credential.https://github.com.helper already has a value that OMC did not write');
    expect(localConfig()).toBe(before);
  });

  it('refuses a login with shell metacharacters before any command runs', async () => {
    const before = localConfig();

    expect(await githubAccountSetCommand('a;touch PWN', 'github.com', repo)).toBe(1);
    expect(existsSync(join(repo, 'PWN'))).toBe(false);
    expect(localConfig()).toBe(before);
  });

  it('succeeds on the SSH origin and upstream by making both push over HTTPS', async () => {
    setRemote('origin', 'git@github.com:o/r.git');
    setRemote('upstream', 'git@github.com:up/r.git');

    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    expect(pushOf('origin')).toMatch(/^https:\/\/github\.com\//);
    expect(pushOf('upstream')).toMatch(/^https:\/\/github\.com\//);
  });

  describe('a push URL that would not use the account', () => {
    it('refuses a pushurl that goes over SSH, naming the remote and no URL', async () => {
      setRemote('origin', 'https://github.com/o/r.git');
      gitIn(repo, ['remote', 'set-url', '--push', 'origin', 'git@github.com:o/r.git']);
      const before = localConfig();

      expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(1);
      expect(err.join('\n')).toContain('git push to origin would not use this account (it goes over SSH)');
      expect(err.join('\n')).not.toContain('git@github.com:o/r.git');
      expect(localConfig()).toBe(before);
    });

    it('refuses a global rewrite of https://github.com/ to SSH, naming the remote and no URL', async () => {
      writeFileSync(globalConfig, '[url "git@github.com:"]\n\tinsteadOf = https://github.com/\n');
      const before = localConfig();

      expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(1);
      expect(err.join('\n')).toContain('git push to origin would not use this account (it goes over SSH)');
      expect(localConfig()).toBe(before);
    });

    it('refuses an HTTPS URL that holds a login, naming the remote and no URL', async () => {
      setRemote('origin', 'https://user:tok-secret@github.com/o/r.git');
      const before = localConfig();

      expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(1);
      expect(err.join('\n')).toContain('git push to origin would not use this account (its URL holds a login)');
      expect(err.join('\n')).not.toContain('tok-secret');
      expect(localConfig()).toBe(before);
    });

    it('refuses an SSH alias that ssh -G resolves to github.com, naming the remote and no URL', async () => {
      setRemote('origin', 'git@gh-alias:o/r.git');
      const before = localConfig();

      expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(1);
      expect(err.join('\n')).toContain('git push to origin would not use this account (it goes over SSH)');
      expect(err.join('\n')).not.toContain('gh-alias');
      expect(localConfig()).toBe(before);
    });

  });
});

describe.skipIf(WINDOWS)('omc github-account show', () => {
  it('reports the account when gh has its login and the remotes use it', async () => {
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    out = [];

    expect(await githubAccountShowCommand({ json: false }, repo)).toBe(0);
    expect(out.join('\n')).toContain('This project uses the GitHub account work on github.com.');
  });

  it('prints the account as JSON', async () => {
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    out = [];

    expect(await githubAccountShowCommand({ json: true }, repo)).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual({ login: 'work', host: 'github.com', ok: true, problem: null });
  });

  it('exits 1 when gh has no login for the account', async () => {
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    process.env.FAKE_GH_REFUSE = '1';

    expect(await githubAccountShowCommand({ json: false }, repo)).toBe(1);
    expect(err.join('\n')).toContain('gh has no login for work on github.com.');
  });

  it('reports no account on a project without one, with exit 0 and no gh call', async () => {
    expect(await githubAccountShowCommand({ json: false }, repo)).toBe(0);
    expect(out.join('\n')).toContain('This project has no GitHub account set.');
  });

  it('reports the unreadable config with exit 1, and does not call gh', async () => {
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    out = [];
    process.env.FAKE_GIT_FAIL = '1';
    process.env.FAKE_GH_LOG = join(root, 'gh.log');

    expect(await githubAccountShowCommand({ json: false }, repo)).toBe(1);
    expect(err.join('\n')).toContain(UNREADABLE);
    expect(out).toEqual([]);
    expect(existsSync(join(root, 'gh.log'))).toBe(false);
  });

  it('prints the unreadable config as a JSON problem, with exit 1 and no gh call', async () => {
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    out = [];
    process.env.FAKE_GIT_FAIL = '1';
    process.env.FAKE_GH_LOG = join(root, 'gh.log');

    expect(await githubAccountShowCommand({ json: true }, repo)).toBe(1);
    expect(JSON.parse(out.join('\n'))).toEqual({ login: null, host: null, ok: false, problem: UNREADABLE });
    expect(existsSync(join(root, 'gh.log'))).toBe(false);
  });
});

describe.skipIf(WINDOWS)('omc github-account clear', () => {
  it('removes the entries set wrote and gives the SSH push URLs back', async () => {
    setRemote('origin', 'git@github.com:o/r.git');
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    expect(pushOf('origin')).toMatch(/^https:\/\/github\.com\//);

    expect(await githubAccountClearCommand(repo)).toBe(0);
    expect(pushOf('origin')).toBe('git@github.com:o/r.git');
    expect(localConfig()).not.toContain('omc.');
    expect(spawnSync('git', ['config', '--local', '--get-all', 'credential.https://github.com.helper'], { cwd: repo, timeout: CMD_TIMEOUT_MS }).status).toBe(1);
    expect(spawnSync('git', ['config', '--local', '--get-all', 'url.https://github.com/.pushInsteadOf'], { cwd: repo, timeout: CMD_TIMEOUT_MS }).status).toBe(1);
    expect(readFileSync(join(repo, '.git', 'config'), 'utf8')).not.toContain('tok-work');
  });

  it('keeps a pushInsteadOf value the user set before set ran', async () => {
    gitIn(repo, ['config', '--local', '--add', 'url.https://github.com/.pushInsteadOf', 'git@github.com:']);
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);

    expect(await githubAccountClearCommand(repo)).toBe(0);
    expect(gitIn(repo, ['config', '--local', '--get-all', 'url.https://github.com/.pushInsteadOf']).trim()).toBe('git@github.com:');
  });

  it('refuses while a team with the pull request flow exists, and changes nothing', async () => {
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    writeTeamWithPrFlow();
    const before = localConfig();

    expect(await githubAccountClearCommand(repo)).toBe(1);
    expect(err.join('\n')).toContain('Team alpha is running with the pull request flow');
    expect(localConfig()).toBe(before);
  });

  it('removes its own entries when omc.githubHost is missing, and keeps foreign values in their order', async () => {
    setRemote('origin', 'git@github.com:o/r.git');
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    gitIn(repo, ['config', '--local', '--add', 'credential.https://github.com.helper', '!first']);
    gitIn(repo, ['config', '--local', '--add', 'credential.https://github.com.helper', '!second']);
    gitIn(repo, ['config', '--local', '--unset-all', 'omc.githubHost']);

    expect(await githubAccountClearCommand(repo)).toBe(0);
    expect(gitIn(repo, ['config', '--local', '--get-all', 'credential.https://github.com.helper']).split('\n').filter(Boolean)).toEqual([
      '!first',
      '!second',
    ]);
    expect(spawnSync('git', ['config', '--local', '--get-all', 'url.https://github.com/.pushInsteadOf'], { cwd: repo, timeout: CMD_TIMEOUT_MS }).status).toBe(1);
    expect(pushOf('origin')).toBe('git@github.com:o/r.git');
    expect(localConfig()).not.toContain('omc.');
  });

  it('removes its own entries when omc.githubHost is invalid', async () => {
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    gitIn(repo, ['config', '--local', 'omc.githubHost', 'not valid!']);

    expect(await githubAccountClearCommand(repo)).toBe(0);
    expect(localConfig()).not.toContain('omc.');
    expect(spawnSync('git', ['config', '--local', '--get-all', 'credential.https://github.com.helper'], { cwd: repo, timeout: CMD_TIMEOUT_MS }).status).toBe(1);
  });

  it('reports no account and changes nothing when none is set', async () => {
    const before = localConfig();

    expect(await githubAccountClearCommand(repo)).toBe(0);
    expect(out.join('\n')).toContain('This project has no GitHub account set. Nothing was changed.');
    expect(localConfig()).toBe(before);
  });

  it('refuses when git fails to read the config, and changes nothing', async () => {
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    const before = localConfig();
    process.env.FAKE_GIT_FAIL = '1';

    expect(await githubAccountClearCommand(repo)).toBe(1);
    expect(err.join('\n')).toContain(`${UNREADABLE} Nothing was changed.`);
    delete process.env.FAKE_GIT_FAIL;
    expect(localConfig()).toBe(before);
  });
});

describe.skipIf(WINDOWS)('the credential helper after gh refuses', () => {
  it('makes git credential fill fail without printing a token of another account', async () => {
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    process.env.FAKE_GH_REFUSE = '1';

    const result = credentialFill(repo);
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain('tok-home');
    expect(result.stdout).not.toContain('password=');
  });

  it('stops git credential fill before it asks GIT_ASKPASS for a password', async () => {
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    process.env.FAKE_GH_REFUSE = '1';
    const askpass = join(root, 'askpass');
    writeFileSync(askpass, '#!/bin/sh\necho tok-askpass\n');
    chmodSync(askpass, 0o755);

    const result = credentialFill(repo, { GIT_ASKPASS: askpass });
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain('tok-askpass');
  });
});

/** Writes $HOME/.netrc (the test HOME) and returns its path. */
function writeNetrc(text: string): string {
  const file = join(root, 'home', '.netrc');
  mkdirSync(join(root, 'home'), { recursive: true });
  writeFileSync(file, text);
  return file;
}

/** The values of the credential helper key, in file order. */
function helperValues(): string[] {
  return gitIn(repo, ['config', '--local', '--null', '--get-all', 'credential.https://github.com.helper']).split('\0').slice(0, -1);
}

describe.skipIf(WINDOWS)('a netrc entry or an Authorization header that bypasses the helper', () => {
  it('refuses set for a login of the host in $HOME/.netrc, naming the file and no login or password', async () => {
    const file = writeNetrc('machine github.com login alice password tok-netrc\n');
    const before = localConfig();

    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(1);
    expect(err.join('\n')).toContain(`${file} has a login for github.com`);
    expect(err.join('\n')).toContain('Nothing was changed.');
    expect(err.join('\n')).not.toContain('alice');
    expect(err.join('\n')).not.toContain('tok-netrc');
    expect(localConfig()).toBe(before);
  });

  it('refuses set for a default entry in $NETRC', async () => {
    const file = join(root, 'other-netrc');
    writeFileSync(file, 'default login alice password tok-netrc\n');
    process.env.NETRC = file;

    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(1);
    expect(err.join('\n')).toContain(`${file} has a default entry, which git may send to github.com.`);
    expect(err.join('\n')).not.toContain('tok-netrc');
  });

  it('accepts a netrc that has entries only for other hosts', async () => {
    writeNetrc('machine gitlab.com login alice password tok-netrc\n');

    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
  });

  it('does not read a password or login named like a keyword as an entry', async () => {
    writeNetrc('machine gitlab.com login machine password default\n');

    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
  });

  it('ignores a netrc line that is commented out', async () => {
    writeNetrc('# machine github.com login alice password tok-netrc\n  # default login alice password tok-netrc\n');

    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
  });

  it.each([
    ['upper-case keywords', 'Machine GitHub.com Login alice Password tok-netrc\n'],
    ['a quoted machine name', 'machine "github.com" login alice password tok-netrc\n'],
    ['an upper-case default entry', 'DEFAULT login alice password tok-netrc\n'],
  ])('refuses a netrc entry written with %s, without printing its password', async (_name, text) => {
    const file = writeNetrc(text);
    const before = localConfig();

    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(1);
    expect(err.join('\n')).toContain(file);
    expect(err.join('\n')).not.toContain('tok-netrc');
    expect(localConfig()).toBe(before);
  });

  it('reads the netrc in the OS home directory when $HOME is another directory', async () => {
    const osHome = join(root, 'os-home');
    mkdirSync(osHome);
    const file = join(osHome, '.netrc');
    writeFileSync(file, 'machine github.com login alice password tok-netrc\n');
    osMock.homedir = osHome;
    const before = localConfig();

    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(1);
    expect(err.join('\n')).toContain(`${file} has a login for github.com`);
    expect(err.join('\n')).not.toContain('tok-netrc');
    expect(localConfig()).toBe(before);
  });

  it('reads $HOME/.netrc when the OS home directory is another directory', async () => {
    const file = writeNetrc('machine github.com login alice password tok-netrc\n');
    osMock.homedir = join(root, 'os-home');

    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(1);
    expect(err.join('\n')).toContain(`${file} has a login for github.com`);
    expect(err.join('\n')).not.toContain('tok-netrc');
  });

  it('refuses set for an Authorization http.extraheader of the host, naming the origin and no value', async () => {
    gitIn(repo, ['config', '--local', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic c2VjcmV0']);
    const before = localConfig();

    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(1);
    expect(err.join('\n')).toContain('file:.git/config sets an Authorization http.extraheader that git sends to github.com');
    expect(err.join('\n')).not.toContain('c2VjcmV0');
    expect(localConfig()).toBe(before);
  });

  it('refuses set for an unscoped Authorization http.extraheader in the global config', async () => {
    writeFileSync(globalConfig, '[http]\n\textraheader = AUTHORIZATION: basic c2VjcmV0\n');

    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(1);
    expect(err.join('\n')).toContain(`file:${globalConfig} sets an Authorization http.extraheader`);
    expect(err.join('\n')).not.toContain('c2VjcmV0');
  });

  it('accepts other headers, and Authorization headers that are scoped to another host', async () => {
    gitIn(repo, ['config', '--local', 'http.https://github.com/.extraheader', 'X-Other: 1']);
    gitIn(repo, ['config', '--local', 'http.https://gitlab.com/.extraheader', 'AUTHORIZATION: basic c2VjcmV0']);

    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
  });

  it.each([
    ['an unscoped', 'http.extraheader'],
    ['a host-scoped', 'http.https://github.com/.extraheader'],
  ])('accepts set when %s empty http.extraheader after an unscoped Authorization header clears it', async (_name, key) => {
    writeFileSync(globalConfig, '[http]\n\textraheader = AUTHORIZATION: basic c2VjcmV0\n');
    gitIn(repo, ['config', '--local', key, '']);

    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
  });

  it.each([
    ['an unscoped empty http.extraheader', 'http.extraheader'],
    ['an empty http.extraheader of another host', 'http.https://gitlab.com/.extraheader'],
  ])('refuses set when %s comes after a host-scoped Authorization header', async (_name, key) => {
    gitIn(repo, ['config', '--local', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic c2VjcmV0']);
    gitIn(repo, ['config', '--local', key, '']);
    const before = localConfig();

    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(1);
    expect(err.join('\n')).toContain('file:.git/config sets an Authorization http.extraheader that git sends to github.com');
    expect(err.join('\n')).not.toContain('c2VjcmV0');
    expect(localConfig()).toBe(before);
  });

  it('refuses set for an Authorization http.extraheader scoped with a wildcard host that covers the host', async () => {
    gitIn(repo, ['config', '--local', 'http.https://*.firma.example/.extraheader', 'AUTHORIZATION: basic c2VjcmV0']);
    const before = localConfig();

    expect(await githubAccountSetCommand('work', 'git.firma.example', repo)).toBe(1);
    expect(err.join('\n')).toContain('sets an Authorization http.extraheader that git sends to git.firma.example');
    expect(err.join('\n')).not.toContain('c2VjcmV0');
    expect(localConfig()).toBe(before);
  });

  it('accepts an Authorization http.extraheader scoped with a wildcard host of another domain', async () => {
    gitIn(repo, ['config', '--local', 'http.https://*.other.example/.extraheader', 'AUTHORIZATION: basic c2VjcmV0']);

    expect(await githubAccountSetCommand('work', 'git.firma.example', repo)).toBe(0);
  });

  it('refuses show for a netrc login of the host written after set, without printing it', async () => {
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    const file = writeNetrc('machine github.com login alice password tok-netrc\n');
    out = [];

    expect(await githubAccountShowCommand({ json: false }, repo)).toBe(1);
    expect(err.join('\n')).toContain(`${file} has a login for github.com`);
    expect(err.join('\n')).not.toContain('tok-netrc');
    expect(out).toEqual([]);
  });

  it('reports an Authorization http.extraheader of the host written after set as a JSON problem, without its value', async () => {
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    gitIn(repo, ['config', '--local', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic c2VjcmV0']);
    out = [];

    expect(await githubAccountShowCommand({ json: true }, repo)).toBe(1);
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed).toEqual({
      login: 'work',
      host: 'github.com',
      ok: false,
      problem: expect.stringContaining('file:.git/config sets an Authorization http.extraheader that git sends to github.com'),
    });
    expect(out.join('\n')).not.toContain('c2VjcmV0');
  });
});

describe.skipIf(WINDOWS)('the git settings that show checks', () => {
  it('refuses show when the credential helper was removed, and names the set command', async () => {
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    gitIn(repo, ['config', '--local', '--unset-all', 'credential.https://github.com.helper']);
    out = [];

    expect(await githubAccountShowCommand({ json: false }, repo)).toBe(1);
    expect(err.join('\n')).toContain('Run: omc github-account set work --host github.com');
    expect(out).toEqual([]);
  });

  it('refuses show when a pushInsteadOf rule was removed', async () => {
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    gitIn(repo, ['config', '--local', '--unset-all', 'url.https://github.com/.pushInsteadOf']);

    expect(await githubAccountShowCommand({ json: false }, repo)).toBe(1);
    expect(err.join('\n')).toContain('pushInsteadOf rules), so git push may not use work. Run: omc github-account set work --host github.com');
  });

  it('refuses show when the helper is not the one set writes', async () => {
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    gitIn(repo, ['config', '--local', '--unset-all', 'credential.https://github.com.helper']);
    gitIn(repo, ['config', '--local', '--add', 'credential.https://github.com.helper', '']);
    gitIn(repo, ['config', '--local', '--add', 'credential.https://github.com.helper', '!omc_github_account() { echo old; }; omc_github_account']);

    expect(await githubAccountShowCommand({ json: false }, repo)).toBe(1);
    expect(err.join('\n')).toContain('omc github-account set work --host github.com');
  });

  it('refuses show when an empty value comes after the OMC helper, since git would clear the helper', async () => {
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    gitIn(repo, ['config', '--local', '--add', 'credential.https://github.com.helper', '']);
    gitIn(repo, ['config', '--local', '--add', 'credential.https://github.com.helper', '!mine']);
    out = [];

    expect(await githubAccountShowCommand({ json: false }, repo)).toBe(1);
    expect(err.join('\n')).toContain('omc github-account set work --host github.com');
    expect(out).toEqual([]);
  });
});

describe.skipIf(WINDOWS)('a failed undo keeps the earlier values out of the messages', () => {
  it('names the keys and a 0600 file in the git directory, and prints no value', async () => {
    gitIn(repo, ['config', '--local', '--add', 'url.https://github.com/.pushInsteadOf', 'https://user:tok-secret@example.com/']);
    setRemote('origin', 'https://user@github.com/o/r.git');
    process.env.FAKE_GIT_FAIL_UNSET = 'url.https://github.com/.pushInsteadOf';

    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(1);
    const message = err.join('\n');
    expect(message).toContain('These keys are not restored: url.https://github.com/.pushInsteadOf.');
    expect(message).not.toContain('tok-secret');

    const files = readdirSync(join(repo, '.git')).filter((name) => /^omc-github-account-.*\.json$/.test(name));
    expect(files).toHaveLength(1);
    expect(message).toContain(files[0]);
    expect(statSync(join(repo, '.git', files[0])).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(repo, '.git', files[0]), 'utf8'))).toEqual({
      'url.https://github.com/.pushInsteadOf': ['https://user:tok-secret@example.com/'],
    });
  });
});

describe.skipIf(WINDOWS)('omc github-account clear removes only the values set wrote', () => {
  it('removes the empty reset only when it is directly before the OMC helper', async () => {
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    gitIn(repo, ['config', '--local', '--add', 'credential.https://github.com.helper', '']);
    gitIn(repo, ['config', '--local', '--add', 'credential.https://github.com.helper', '!mine']);

    expect(await githubAccountClearCommand(repo)).toBe(0);
    expect(helperValues()).toEqual(['', '!mine']);
  });

  it('removes the pushInsteadOf sources and the helper when omc.githubHost is gone and the helper was removed by hand', async () => {
    setRemote('origin', 'git@github.com:o/r.git');
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(0);
    gitIn(repo, ['config', '--local', '--unset-all', 'credential.https://github.com.helper']);
    gitIn(repo, ['config', '--local', '--unset-all', 'omc.githubHost']);

    expect(await githubAccountClearCommand(repo)).toBe(0);
    expect(pushOf('origin')).toBe('git@github.com:o/r.git');
    expect(spawnSync('git', ['config', '--local', '--get-all', 'url.https://github.com/.pushInsteadOf'], { cwd: repo, timeout: CMD_TIMEOUT_MS }).status).toBe(1);
    expect(localConfig()).not.toContain('omc.');
  });

  it('names the config file of a team whose config is not JSON, for set and clear', async () => {
    const dir = join(teamOmcRoot(repo), 'state', 'team', 'alpha');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'config.json');
    writeFileSync(file, '{ not json');

    const named = join('state', 'team', 'alpha', 'config.json');
    expect(await githubAccountSetCommand('work', 'github.com', repo)).toBe(1);
    expect(err.join('\n')).toContain(`cannot be read as JSON. Fix or remove that file. Nothing was changed.`);
    expect(err.join('\n')).toContain(named);
    expect(await githubAccountClearCommand(repo)).toBe(1);
    expect(err.join('\n')).toContain(named);
  });
});
