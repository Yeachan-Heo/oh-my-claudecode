import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, execSync } from 'child_process';
import { homedir } from 'os';
import { join } from 'path';

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    existsSync: vi.fn(),
    mkdirSync: vi.fn(),
    readFileSync: vi.fn(),
    rmSync: vi.fn(),
    symlinkSync: vi.fn(),
    lstatSync: vi.fn((target: unknown) => ({
      isDirectory: () => typeof target === 'string' && !target.endsWith('/.git'),
      isSymbolicLink: () => false,
    })),
  };
});

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execSync: vi.fn(),
    execFileSync: vi.fn(),
  };
});

vi.mock('../../../config/loader.js', () => ({
  loadConfig: vi.fn(),
}));

vi.mock('../../../providers/index.js', () => ({
  parseRemoteUrl: vi.fn(),
  getProvider: vi.fn(),
}));

import { existsSync, readFileSync, rmSync, symlinkSync } from 'fs';
import { loadConfig } from '../../../config/loader.js';
import { getProvider, parseRemoteUrl } from '../../../providers/index.js';
import { GitLabProvider } from '../../../providers/gitlab.js';
import { teleportCommand, teleportRemoveCommand } from '../teleport.js';

describe('teleportCommand', () => {
  const getProviderMock = vi.mocked(getProvider, { partial: true });

  /** The answers of git and gh that every test starts from. */
  function execFileAnswer(command: string, args: string[]) {
    if (command === 'git' && args.join(' ') === 'rev-parse --show-toplevel') return '/repo';
    if (command === 'git' && args.join(' ') === 'remote get-url origin') return 'git@github.com:owner/repo.git';
    if (command === 'git' && args[0] === 'ls-remote') return `${'a'.repeat(40)}\t${args.at(-1)}\n`;
    // Like git, a local branch that does not exist makes `rev-parse --verify --quiet refs/heads/<name>` fail.
    if (command === 'git' && args[0] === 'rev-parse' && args.includes('--quiet') && args.at(-1)?.startsWith('refs/heads/')) {
      throw new Error(`Command failed: git ${args.join(' ')}`);
    }
    if (command === 'git' && args.includes('--verify')) return 'a'.repeat(40);
    // A plain GitHub repository, not a fork: the fork source search finds nothing.
    if (command === 'gh') return '{"isFork":false,"parent":null}';
    return Buffer.from('');
  }

  beforeEach(() => {
    vi.resetAllMocks();

    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(execFileAnswer);

    (existsSync as ReturnType<typeof vi.fn>).mockImplementation((target: unknown) => {
      if (typeof target !== 'string') return false;
      if (target === '/root/issue') return true;
      if (target.includes('/issue/repo-')) return false;
      if (target === '/repo/package-lock.json') return true;
      if (target === '/repo/node_modules') return true;
      return false;
    });

    (readFileSync as ReturnType<typeof vi.fn>).mockImplementation((target: unknown) => {
      if (target === '/repo/package.json') return '{"name":"repo","version":"1.0.0"}';
      if (typeof target === 'string' && target.includes('/issue/repo-1/package.json')) {
        return '{"name":"repo","version":"1.0.0"}';
      }
      throw new Error(`unexpected readFileSync(${String(target)})`);
    });

    (loadConfig as ReturnType<typeof vi.fn>).mockReturnValue({
      teleport: { symlinkNodeModules: true },
    });

    (parseRemoteUrl as ReturnType<typeof vi.fn>).mockReturnValue({
      owner: 'owner',
      repo: 'repo',
      provider: 'github',
    });

    getProviderMock.mockReturnValue({
      displayName: 'GitHub',
      getRequiredCLI: () => 'gh',
      viewPR: () => null,
      viewIssue: () => ({ title: 'test issue' }),
      prRefspec: null,
    });
  });

  it('passes branchName and baseBranch as discrete array arguments, never as a shell string', async () => {
    await teleportCommand('#1', { base: 'main; touch /tmp/pwned', worktreePath: '/root' });

    expect(execFileSync).toHaveBeenCalledWith(
      'git',
      ['fetch', 'origin', 'main; touch /tmp/pwned'],
      { cwd: '/repo', stdio: 'pipe', windowsHide: true, env: expect.objectContaining({ GIT_TERMINAL_PROMPT: '0' }) },
    );
  });

  it('fetches the fork source without waiting for a credentials prompt', async () => {
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation((command: string, args: string[]) => {
      if (command === 'gh') return '{"isFork":true,"parent":{"name":"repo","owner":{"login":"upstream"}}}';
      return execFileAnswer(command, args);
    });

    await teleportCommand('#1', { base: 'dev', worktreePath: '/root' });

    const noPrompt = expect.objectContaining({ GIT_TERMINAL_PROMPT: '0' });
    const source = 'https://github.com/upstream/repo.git';
    expect(execFileSync).toHaveBeenCalledWith(
      'git',
      ['ls-remote', '--refs', '--', source, 'refs/heads/dev'],
      expect.objectContaining({ env: noPrompt }),
    );
    expect(execFileSync).toHaveBeenCalledWith(
      'git',
      ['fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', '--', source, 'a'.repeat(40)],
      expect.objectContaining({ env: noPrompt }),
    );
  });

  it('names origin/<branch> in the fork fetch error when no base was given', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation((command: string, args: string[]) => {
      if (command === 'gh') return '{"isFork":true,"parent":{"name":"repo","owner":{"login":"upstream"}}}';
      if (command === 'git' && args[0] === 'ls-remote') {
        throw new Error('Command failed: git ls-remote\nfatal: unable to access the upstream remote');
      }
      return execFileAnswer(command, args);
    });

    const result = await teleportCommand('#1', { worktreePath: '/root' });

    expect(result.success).toBe(false);
    expect(result.error).toContain('--base origin/<branch>');
    expect(result.error).not.toContain('origin/main');
    expect(execFileSync).not.toHaveBeenCalledWith('git', expect.arrayContaining(['worktree', 'add']), expect.anything());
  });

  it('names the given base in the fork fetch error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation((command: string, args: string[]) => {
      if (command === 'gh') return '{"isFork":true,"parent":{"name":"repo","owner":{"login":"upstream"}}}';
      if (command === 'git' && args[0] === 'ls-remote') {
        throw new Error('Command failed: git ls-remote\nfatal: unable to access the upstream remote');
      }
      return execFileAnswer(command, args);
    });

    const result = await teleportCommand('#1', { base: 'release', worktreePath: '/root' });

    expect(result.success).toBe(false);
    expect(result.error).toContain('--base origin/release');
    expect(result.error).not.toContain('<branch>');
  });

  it('reads the repository from the directory it is given, not from the process directory', async () => {
    await teleportCommand('#1', { worktreePath: '/root', cwd: '/projects/trasa' });

    expect(execFileSync).toHaveBeenCalledWith(
      'git',
      ['rev-parse', '--show-toplevel'],
      expect.objectContaining({ cwd: '/projects/trasa' }),
    );
    expect(execFileSync).toHaveBeenCalledWith(
      'git',
      ['remote', 'get-url', 'origin'],
      expect.objectContaining({ cwd: '/projects/trasa' }),
    );
  });

  it('does not invoke execSync for git fetch/branch/worktree creation commands', async () => {
    await teleportCommand('#2', { base: 'dev', worktreePath: '/root' });

    const execSyncCalls = (execSync as ReturnType<typeof vi.fn>).mock.calls;
    const gitShellCalls = execSyncCalls.filter((args: unknown[]) => {
      const cmd = args[0];
      return typeof cmd === 'string' &&
        (cmd.includes('git fetch') || cmd.includes('git branch') || cmd.includes('git worktree add'));
    });
    expect(gitShellCalls).toHaveLength(0);
  });

  it('symlinks node_modules when package.json matches and config allows it', async () => {
    await teleportCommand('#1', { worktreePath: '/root' });

    expect(symlinkSync).toHaveBeenCalledWith(
      '/repo/node_modules',
      '/root/issue/repo-1/node_modules',
      expect.stringMatching(/dir|junction/),
    );

    const installCalls = (execFileSync as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([cmd]) => cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn',
    );
    expect(installCalls).toHaveLength(0);
  });

  it('falls back to install with a warning when package.json differs', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    (readFileSync as ReturnType<typeof vi.fn>).mockImplementation((target: unknown) => {
      if (target === '/repo/package.json') return '{"name":"repo","version":"1.0.0"}';
      if (typeof target === 'string' && target.includes('/issue/repo-1/package.json')) {
        return '{"name":"repo","version":"2.0.0"}';
      }
      throw new Error(`unexpected readFileSync(${String(target)})`);
    });

    await teleportCommand('#1', { worktreePath: '/root' });

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('package.json differs'));
    expect(symlinkSync).not.toHaveBeenCalled();
    expect(execFileSync).toHaveBeenCalledWith('npm', ['install'], expect.objectContaining({ cwd: '/root/issue/repo-1' }));
  });

  it('falls back to pnpm install when symlinking is disabled in config', async () => {
    (loadConfig as ReturnType<typeof vi.fn>).mockReturnValue({
      teleport: { symlinkNodeModules: false },
    });
    (existsSync as ReturnType<typeof vi.fn>).mockImplementation((target: unknown) => {
      if (typeof target !== 'string') return false;
      if (target === '/root/issue') return true;
      if (target.includes('/issue/repo-')) return false;
      if (target === '/repo/pnpm-lock.yaml') return true;
      if (target === '/repo/node_modules') return true;
      return false;
    });

    await teleportCommand('#1', { worktreePath: '/root' });

    expect(symlinkSync).not.toHaveBeenCalled();
    expect(execFileSync).toHaveBeenCalledWith('pnpm', ['install'], expect.objectContaining({ cwd: '/root/issue/repo-1' }));
  });

  it('falls back to yarn install when parent package.json cannot be read', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    (existsSync as ReturnType<typeof vi.fn>).mockImplementation((target: unknown) => {
      if (typeof target !== 'string') return false;
      if (target === '/root/issue') return true;
      if (target.includes('/issue/repo-')) return false;
      if (target === '/repo/yarn.lock') return true;
      if (target === '/repo/node_modules') return true;
      return false;
    });
    (readFileSync as ReturnType<typeof vi.fn>).mockImplementation((target: unknown) => {
      if (typeof target === 'string' && target.includes('/issue/repo-1/package.json')) {
        return '{"name":"repo","version":"1.0.0"}';
      }
      throw new Error(`unexpected readFileSync(${String(target)})`);
    });

    await teleportCommand('#1', { worktreePath: '/root' });

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('could not read package.json'));
    expect(execFileSync).toHaveBeenCalledWith('yarn', ['install'], expect.objectContaining({ cwd: '/root/issue/repo-1' }));
  });

  describe('worktree without a readable package.json', () => {
    beforeEach(() => {
      // A Python, Go or Rust repository: no package.json, lockfile or node_modules.
      (existsSync as ReturnType<typeof vi.fn>).mockImplementation((target: unknown) => target === '/root/issue');
      (readFileSync as ReturnType<typeof vi.fn>).mockImplementation((target: unknown) => {
        throw Object.assign(new Error(`ENOENT: no such file or directory, open '${String(target)}'`), { code: 'ENOENT' });
      });
      // Like the real package managers, an install fails when there is no package.json.
      (execFileSync as ReturnType<typeof vi.fn>).mockImplementation((command: string, args: string[]) => {
        if (command === 'git' && args.join(' ') === 'rev-parse --show-toplevel') return '/repo';
        if (command === 'git' && args.join(' ') === 'remote get-url origin') return 'git@github.com:owner/repo.git';
        if (command === 'gh') return '{"isFork":false,"parent":null}';
        if (command === 'npm' || command === 'pnpm' || command === 'yarn') {
          throw new Error(`Command failed: ${command} ${args.join(' ')}`);
        }
        // Like git, a local branch that does not exist makes `rev-parse --verify --quiet refs/heads/<name>` fail.
        if (command === 'git' && args[0] === 'rev-parse' && args.includes('--quiet')) {
          throw new Error(`Command failed: git ${args.join(' ')}`);
        }
        return Buffer.from('');
      });
    });

    it.each([true, false])('skips the dependency step for a repository with no package.json (symlinkNodeModules=%s)', async (symlink) => {
      (loadConfig as ReturnType<typeof vi.fn>).mockReturnValue({ teleport: { symlinkNodeModules: symlink } });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      const result = await teleportCommand('#1', { worktreePath: '/root' });

      const installCalls = (execFileSync as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([cmd]) => cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn',
      );
      expect(installCalls).toHaveLength(0);
      expect(symlinkSync).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Worktree created successfully!'));
      expect(result).toMatchObject({ success: true, worktreePath: '/root/issue/repo-1' });
    });

    it('still installs when the package.json exists but cannot be read', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      (existsSync as ReturnType<typeof vi.fn>).mockImplementation(
        (target: unknown) => target === '/root/issue' || target === '/root/issue/repo-1/package.json',
      );
      (readFileSync as ReturnType<typeof vi.fn>).mockImplementation((target: unknown) => {
        throw Object.assign(new Error(`EACCES: permission denied, open '${String(target)}'`), { code: 'EACCES' });
      });

      await teleportCommand('#1', { worktreePath: '/root' });

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('could not read package.json'));
      expect(execFileSync).toHaveBeenCalledWith('npm', ['install'], expect.objectContaining({ cwd: '/root/issue/repo-1' }));
    });
  });

  it.each([
    ['https://github.com/owner/repo/issues/7/', 7],
    ['https://github.com/owner/repo/pull/8/files', 8],
    ['https://github.com/owner/repo/pull/9/commits?w=1', 9],
    ['https://github.com/owner/repo/pull/12.diff', 12],
    ['https://github.com/owner/repo/pull/13.patch', 13],
    ['https://gitlab.com/group/sub/repo/-/merge_requests/10/diffs', 10],
    ['https://gitlab.com/group/sub/repo/-/merge_requests/14.patch', 14],
    ['https://gitlab.com/group/sub/repo/-/merge_requests/15.diff', 15],
    ['https://gitlab.com/group/sub/repo/-/issues/16/?a=1#note_2', 16],
    ['https://bitbucket.org/ws/repo/pull-requests/11/diff', 11],
  ])('reads the number from %s instead of treating it as a feature name', async (ref, number) => {
    const view = vi.fn(() => ({ title: 'resource' }));
    getProviderMock.mockReturnValue({ viewPR: view, viewIssue: view });

    await teleportCommand(ref, { worktreePath: '/root', json: true });

    expect(view).toHaveBeenCalledWith(number, expect.any(String), 'repo');
  });

  it('still checks for a PR first for GitHub issue URLs', async () => {
    getProviderMock.mockReturnValue({
      viewPR: () => ({ title: 'PR', headBranch: 'topic' }),
      viewIssue: () => ({ title: 'issue' }),
    });

    const result = await teleportCommand('https://github.com/owner/repo/issues/7/', { worktreePath: '/root', json: true });

    expect(result.branch).toBe('topic');
  });

  it.each([
    'https://github.com/owner/repo/pull/13.diff',
    'https://bitbucket.org/ws/repo/pull-requests/13/diff',
  ])('still falls back to an issue when the PR lookup for %s misses', async ref => {
    const viewPR = vi.fn(() => null);
    const viewIssue = vi.fn(() => ({ title: 'test issue' }));
    getProviderMock.mockReturnValue({ viewPR, viewIssue, getRequiredCLI: () => null });

    const result = await teleportCommand(ref, { worktreePath: '/root', json: true });

    expect(viewPR).toHaveBeenCalledBefore(viewIssue);
    expect(result.branch).toBe('fix/13-test-issue');
  });

  describe('GitLab references', () => {
    const issueUrl = 'https://gitlab.com/group/sub/repo/-/issues/13';
    const mrUrl = 'https://gitlab.com/group/sub/repo/-/merge_requests/13';
    const options = { worktreePath: '/root', json: true };
    const provider = new GitLabProvider();
    const viewPR = vi.spyOn(provider, 'viewPR');
    const viewIssue = vi.spyOn(provider, 'viewIssue');

    beforeEach(() => {
      vi.mocked(parseRemoteUrl).mockReturnValue({ provider: 'gitlab', host: 'gitlab.com', owner: 'owner', repo: 'repo' });
      getProviderMock.mockReturnValue(provider);
      viewPR.mockReturnValue({ title: 'Open MR', headBranch: 'mr-head' });
      viewIssue.mockReturnValue({ title: 'Open issue' });
    });

    it.each([issueUrl, `${issueUrl}/?a=1#note_2`])('uses the issue for %s even when an MR has the same number', async ref => {
      const result = await teleportCommand(ref, options);

      expect(result).toEqual({ success: true, branch: 'fix/13-open-issue', worktreePath: join('/root', 'issue', 'repo-13') });
      expect(viewIssue).toHaveBeenCalledExactlyOnceWith(13, 'group/sub', 'repo');
      expect(viewPR).not.toHaveBeenCalled();
    });

    it.each([
      [mrUrl, 'group/sub'],
      [`${mrUrl}/diffs`, 'group/sub'],
      [`${mrUrl}.patch`, 'group/sub'],
      [`${mrUrl}.diff`, 'group/sub'],
      ['group/repo!13', 'group'],
      ['13', 'owner'],
      ['group/repo#13', 'group'],
    ])('checks out the available MR head for %s', async (ref, owner) => {
      const result = await teleportCommand(ref, options);

      expect(result).toEqual({ success: true, branch: 'mr-head', worktreePath: join('/root', 'pr', 'repo-13') });
      expect(viewPR).toHaveBeenCalledExactlyOnceWith(13, owner, 'repo');
      expect(viewIssue).not.toHaveBeenCalled();
    });

    it.each([
      [issueUrl, 'group/sub/repo', viewIssue, viewPR],
      [mrUrl, 'group/sub/repo', viewPR, viewIssue],
      [`${mrUrl}.patch`, 'group/sub/repo', viewPR, viewIssue],
      ['group/repo!13', 'group/repo', viewPR, viewIssue],
    ])('does not switch types when %s is missing', async (ref, repoPath, requested, other) => {
      requested.mockReturnValue(null);

      const result = await teleportCommand(ref, options);

      expect(result).toEqual({ success: false, error: expect.stringContaining(`Could not fetch info for #13 in ${repoPath} from GitLab`) });
      expect(requested).toHaveBeenCalledTimes(1);
      expect(other).not.toHaveBeenCalled();
      expect(execFileSync).not.toHaveBeenCalledWith('git', expect.arrayContaining(['worktree', 'add']), expect.anything());
    });

    it.each(['13', 'group/repo#13'])('falls back to the issue for %s when the MR is missing', async ref => {
      viewPR.mockReturnValue(null);

      const result = await teleportCommand(ref, options);

      expect(viewPR).toHaveBeenCalledBefore(viewIssue);
      expect(result.branch).toBe('fix/13-open-issue');
    });
  });
});

describe('teleportRemoveCommand', () => {
  const worktreeRoot = join(homedir(), 'Workspace', 'omc-worktrees');
  const targetPath = join(worktreeRoot, 'repo-3089');

  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    (existsSync as ReturnType<typeof vi.fn>).mockImplementation((target: unknown) => target === targetPath);
    (execFileSync as ReturnType<typeof vi.fn>).mockReturnValue(Buffer.from(''));
  });

  it.each(['.git', '/repo/.git', 'C:\\repo\\.git'])(
    'refuses a main repo git-dir shape %s and does not remove the directory',
    async (gitDir) => {
      (execFileSync as ReturnType<typeof vi.fn>).mockImplementation((command: string, args: string[]) => {
        if (command === 'git' && args.join(' ') === 'status --porcelain') return '';
        if (command === 'git' && args.join(' ') === 'rev-parse --git-dir') return `${gitDir}\n`;
        return Buffer.from('');
      });

      const result = await teleportRemoveCommand(targetPath, {});

      expect(result).toBe(1);
      expect(rmSync).not.toHaveBeenCalled();
      expect(execFileSync).not.toHaveBeenCalledWith(
        'git',
        expect.arrayContaining(['worktree', 'remove']),
        expect.anything(),
      );
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('is not a registered worktree git-dir'));
    },
  );

  it('refuses an unexpected non-worktree git-dir and does not remove the directory', async () => {
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation((command: string, args: string[]) => {
      if (command === 'git' && args.join(' ') === 'status --porcelain') return '';
      if (command === 'git' && args.join(' ') === 'rev-parse --git-dir') return '/tmp/unexpected/gitdir\n';
      return Buffer.from('');
    });

    const result = await teleportRemoveCommand(targetPath, { force: true });

    expect(result).toBe(1);
    expect(rmSync).not.toHaveBeenCalled();
    expect(execFileSync).not.toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['worktree', 'remove']),
      expect.anything(),
    );
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('is not a registered worktree git-dir'));
  });

  it('removes a registered worktree through git worktree remove', async () => {
    (execFileSync as ReturnType<typeof vi.fn>).mockImplementation((command: string, args: string[]) => {
      if (command === 'git' && args.join(' ') === 'status --porcelain') return '';
      if (command === 'git' && args.join(' ') === 'rev-parse --git-dir') return '/repo/.git/worktrees/repo-3089\n';
      return Buffer.from('');
    });

    const result = await teleportRemoveCommand(targetPath, { force: true });

    expect(result).toBe(0);
    expect(rmSync).not.toHaveBeenCalled();
    expect(execFileSync).toHaveBeenCalledWith(
      'git',
      ['worktree', 'remove', '--force', targetPath],
      { cwd: '/repo', stdio: 'pipe', windowsHide: true },
    );
  });
});
