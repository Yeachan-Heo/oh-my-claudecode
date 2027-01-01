import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as providers from '../../../providers/index.js';
import { GitHubProvider } from '../../../providers/github.js';
import type { PRInfo } from '../../../providers/types.js';
import { worktreeRefsOf } from '../../../../scripts/lib/work-refs.mjs';
import { teleportCommand } from '../teleport.js';

vi.mock('../../../config/loader.js', () => ({ loadConfig: () => ({}) }));

const prUrl = 'https://github.com/parent/repo/pull/42';
const prRef = 'refs/pull/42/head';
const cwd = process.cwd();
let root: string;
let worktreePath: string;
let origin: string;
let upstream: string;

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], {
    encoding: 'utf8', stdio: 'pipe',
  }).trim();
}

// Keep the new commit exclusively on the bare remote until teleport fetches it.
function publish(remote: string, ref = prRef): string {
  const sha = git('-C', remote, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', remote);
  git('-C', remote, 'update-ref', ref, sha);
  return sha;
}

// Put a gh stub first on PATH. It prints `output` and exits with `status`.
function stubGh(output: string, status = 0): void {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nprintf '%s' '${output}'\nexit ${status}\n`, { mode: 0o755 });
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
}

// Put a gh stub first on PATH. It answers `gh api repos/<repo> --jq .permissions.push` from `pushAccess`, and fails for other repositories.
function stubGhPushAccess(pushAccess: Record<string, boolean>): void {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const cases = Object.entries(pushAccess).map(([repo, allowed]) => `  repos/${repo}) printf '%s' '${allowed}' ;;`);
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\ncase "$2" in\n${cases.join('\n')}\n  *) exit 1 ;;\nesac\n`, { mode: 0o755 });
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
}

describe('teleport GitHub PR worktrees', () => {
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-teleport-')));
    worktreePath = join(root, 'reviews');
    origin = join(root, 'fork/repo.git');
    upstream = join(root, 'parent/repo.git');
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY']) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'gitconfig'));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
    git('init', '--template=', '-b', 'main', join(root, 'repo'));
    process.chdir(join(root, 'repo'));
    writeFileSync('note', 'base');
    git('add', 'note');
    git('commit', '-m', 'base');
    git('clone', '--bare', '.', origin);
    git('clone', '--bare', '.', upstream);
    git('remote', 'add', 'origin', 'https://github.com/fork/repo.git');
    git('remote', 'add', 'upstream', 'https://github.com/parent/repo.git');

    // Redirect transport to local Git. remote get-url also expands insteadOf, and a raw pushurl stays a plain path,
    // so restore the GitHub URL for provider detection only. A bare repository under root stands for GitHub:
    // its owner and repository are the last two path segments, whatever lies above them.
    const local = pathToFileURL(root).href;
    git('config', `url.${local}/.insteadOf`, 'https://github.com/');
    const parseRemoteUrl = providers.parseRemoteUrl;
    vi.spyOn(providers, 'parseRemoteUrl').mockImplementation(url => {
      const inRoot = url.startsWith(local) ? url.slice(local.length) : url.startsWith(root) ? url.slice(root.length) : null;
      return parseRemoteUrl(inRoot === null ? url : `https://github.com/${inRoot.split('/').slice(-2).join('/')}`);
    });
    vi.spyOn(GitHubProvider.prototype, 'viewPR').mockReturnValue({ title: 'Review', headBranch: 'topic' });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.chdir(cwd);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([false, true])('checks out the requested upstream head (fork has its own #42: %s)', async sameNumber => {
    const target = publish(upstream);
    if (sameNumber) {
      publish(origin);
      git('-C', upstream, 'update-ref', `refs/heads/${prRef}`, 'HEAD');
    }

    const result = await teleportCommand(prUrl, { worktreePath, json: true });

    expect(GitHubProvider.prototype.viewPR).toHaveBeenCalledWith(42, 'parent', 'repo');
    expect(result).toMatchObject({ success: true, branch: 'topic' });
    expect(git('rev-parse', 'refs/heads/topic')).toBe(target);
    expect(git('-C', result.worktreePath!, 'rev-parse', 'HEAD')).toBe(target);
    expect(git('-C', result.worktreePath!, 'branch', '--show-current')).toBe('topic');
  });

  it.each(['existing', 'checked out'])(
    'keeps a local topic branch (%s) and names the pull request branch pr-42-topic', async branch => {
      const target = publish(upstream);
      if (branch === 'existing') git('branch', 'topic');
      else git('switch', '-c', 'topic');
      const topic = git('rev-parse', 'refs/heads/topic');

      const result = await teleportCommand(prUrl, { worktreePath, json: true });

      expect(result).toMatchObject({ success: true, branch: 'pr-42-topic' });
      expect(git('rev-parse', 'refs/heads/topic')).toBe(topic);
      expect(git('-C', result.worktreePath!, 'rev-parse', 'HEAD')).toBe(target);
      expect(git('-C', result.worktreePath!, 'branch', '--show-current')).toBe('pr-42-topic');
    },
  );

  it('uses a matching SSH fetch remote even with an HTTPS origin', async () => {
    const target = publish(upstream);
    git('remote', 'rename', 'upstream', 'source');
    git('remote', 'set-url', 'source', 'ssh://git@github.com:2222/parent/repo.git');
    // Replace the HTTPS rewrite so only the configured SSH transport reaches the bare repo.
    git('config', `url.${pathToFileURL(root).href}/.insteadOf`, 'ssh://git@github.com:2222/');

    const result = await teleportCommand(prUrl, { worktreePath, json: true });

    expect(result.success).toBe(true);
    expect(git('-C', result.worktreePath!, 'rev-parse', 'HEAD')).toBe(target);
  });

  it.each(['git@github.com:', 'ssh://git@github.com:2222/'])(
    'keeps the origin transport %s for a renamed repository without a matching fetch remote', async prefix => {
      const target = publish(upstream);
      git('remote', 'set-url', 'origin', `${prefix}legacy/repo.git`);
      git('remote', 'set-url', 'upstream', 'https://gitlab.com/parent/repo.git');
      git('remote', 'set-url', '--push', 'upstream', 'https://github.com/parent/repo.git');
      git('config', '--unset', `url.${pathToFileURL(root).href}/.insteadOf`);
      git('config', `url.${pathToFileURL(upstream).href}.insteadOf`, `${prefix}parent/repo.git`);

      const result = await teleportCommand(prUrl, { worktreePath, json: true });

      expect(result.success).toBe(true);
      expect(git('-C', result.worktreePath!, 'rev-parse', 'HEAD')).toBe(target);
    },
  );

  it('checks out a PR on origin independently of --base', async () => {
    const head = publish(origin);
    const result = await teleportCommand('#42', { worktreePath, base: 'absent', json: true });
    expect(result.success).toBe(true);
    expect(git('-C', result.worktreePath!, 'rev-parse', 'HEAD')).toBe(head);
  });

  it.each<[string | undefined, boolean]>([['1', true], [undefined, false]])('records the number of the worktree only with OMC_WORK_REFS=1 (switch: %s)', async (switchValue, recorded) => {
    const omcHome = join(root, 'omc-home');
    vi.stubEnv('OMC_HOME', omcHome);
    vi.stubEnv('OMC_WORK_REFS', switchValue);
    const head = publish(origin);

    const result = await teleportCommand('#42', { worktreePath, json: true });

    expect(result.success).toBe(true);
    expect(git('-C', result.worktreePath!, 'rev-parse', 'HEAD')).toBe(head);
    expect(worktreeRefsOf(result.worktreePath!)).toEqual(
      recorded ? [{ number: 42, repo: 'repo', intent: 'work', source: 'teleport' }] : [],
    );
    expect(existsSync(join(omcHome, 'state', 'work-refs'))).toBe(recorded);
  });

  it.each([
    ['missing', 'absent'],
    ['offline', 'absent'],
    ['non-commit', 'absent'],
    ['fetch failure', 'absent'],
    ['missing', 'existing'],
  ])('preserves user state on failure (remote: %s, local topic: %s)', async (remote, branch) => {
    if (remote === 'offline') rmSync(upstream, { recursive: true });
    if (remote === 'non-commit') git('-C', upstream, 'update-ref', prRef, 'HEAD^{tree}');
    if (remote === 'fetch failure') {
      // Cache the real head first, then make fetch fail while ls-remote still succeeds.
      const target = publish(upstream);
      git('fetch', 'upstream', prRef);
      git('config', 'fetch.recurseSubmodules', 'invalid');
      expect(git('ls-remote', '--refs', 'upstream', prRef)).toContain(target);
      expect(git('rev-parse', 'FETCH_HEAD')).toBe(target);
    }
    if (branch === 'existing') git('branch', 'topic');
    writeFileSync('note', 'local edits');
    const branches = git('show-ref', '--heads');
    const worktrees = git('worktree', 'list', '--porcelain');

    const result = await teleportCommand(prUrl, { worktreePath });

    expect(result.success).toBe(false);
    expect(result.error).toContain('#42');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(result.error!));
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('successfully'));
    expect(git('show-ref', '--heads')).toBe(branches);
    expect(git('worktree', 'list', '--porcelain')).toBe(worktrees);
    expect(readFileSync('note', 'utf8')).toBe('local edits');
    expect(existsSync(join(worktreePath, 'pr/repo-42'))).toBe(false);
  });

  it.each(['existing', 'checked out'])(
    'checks out a cross-repository PR as pr-42-topic when a local topic branch exists (local topic: %s)',
    async (branch) => {
      const target = publish(upstream);
      vi.mocked(GitHubProvider.prototype.viewPR).mockReturnValue({
        title: 'Review', headBranch: 'topic', head: { repository: 'alice/repo', crossRepository: true, maintainerCanModify: true },
      });
      stubGhPushAccess({ 'alice/repo': true });
      if (branch === 'existing') git('branch', 'topic');
      if (branch === 'checked out') git('switch', '-c', 'topic');
      const topic = git('rev-parse', 'refs/heads/topic');
      const current = git('branch', '--show-current');
      writeFileSync('note', 'local edits');

      const result = await teleportCommand(prUrl, { worktreePath, json: true });

      expect(result).toMatchObject({ success: true, branch: 'pr-42-topic' });
      expect(git('-C', result.worktreePath!, 'rev-parse', 'HEAD')).toBe(target);
      expect(git('rev-parse', 'refs/heads/pr-42-topic')).toBe(target);
      expect(git('rev-parse', 'refs/heads/topic')).toBe(topic);
      expect(git('branch', '--show-current')).toBe(current);
      expect(readFileSync('note', 'utf8')).toBe('local edits');
    },
  );

  it('rejects a checkout hook moving the new worktree back to main', async () => {
    const target = publish(upstream);
    const base = git('rev-parse', 'HEAD');
    git('config', 'core.hooksPath', root);
    writeFileSync(join(root, 'post-checkout'), '#!/bin/sh\ngit update-ref HEAD refs/heads/main\n', { mode: 0o755 });

    const result = await teleportCommand(prUrl, { worktreePath, json: true });

    expect(result.success).toBe(false);
    expect(result.error).toContain(target);
    expect(result.error).toContain(base);
    expect(console.log).not.toHaveBeenCalled();
  });

  it('reports a missing PR as JSON and exits 1 even if a branch name matches the ref suffix', async () => {
    // Git can resolve refs/pull/42/head to refs/heads/refs/pull/42/head.
    publish(upstream, `refs/heads/${prRef}`);
    publish(origin);
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
    const { buildProgram } = await import('../../index.js');
    const exitCode = process.exitCode;
    try {
      process.exitCode = undefined;
      await buildProgram().parseAsync(['node', 'omc', 'teleport', prUrl, '--path', worktreePath, '--json']);
      expect(process.exitCode).toBe(1);
      expect(console.log).toHaveBeenCalledTimes(1);
      expect(JSON.parse(vi.mocked(console.log).mock.calls[0][0])).toEqual({
        success: false, error: expect.stringContaining(prRef),
      });
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('omc teleport is removed'));
      expect(git('branch', '--list', 'topic')).toBe('');
      expect(existsSync(join(worktreePath, 'pr/repo-42'))).toBe(false);
    } finally {
      process.exitCode = exitCode;
    }
  });

  it.each([
    ['#19', 'fix/19-issue'],
    ['search', 'feat/search'],
  ])('still creates %s from the requested base', async (ref, branch) => {
    vi.mocked(GitHubProvider.prototype.viewPR).mockReturnValue(null);
    vi.spyOn(GitHubProvider.prototype, 'viewIssue').mockReturnValue({ title: 'Issue' });
    const base = publish(upstream, 'refs/heads/release');
    const result = await teleportCommand(ref, { worktreePath, base: 'release', json: true });
    expect(result).toMatchObject({ success: true, branch });
    expect(git('-C', result.worktreePath!, 'rev-parse', 'HEAD')).toBe(base);
  });

  describe('fork source', () => {
    const forkParentJson = '{"isFork":true,"parent":{"owner":{"login":"parent"},"name":"repo"}}';

    it('starts a feature from the default branch of the upstream remote', async () => {
      const target = publish(upstream, 'refs/heads/main');

      const result = await teleportCommand('search', { worktreePath, json: true });

      expect(result).toEqual({
        success: true,
        worktreePath: join(worktreePath, 'feat/repo-search'),
        branch: 'feat/search',
        base: 'main',
        baseRepository: 'parent/repo',
        warnings: [],
      });
      expect(git('-C', result.worktreePath!, 'rev-parse', 'HEAD')).toBe(target);
    });

    it('starts from the default branch that the upstream HEAD names', async () => {
      publish(upstream, 'refs/heads/main');
      const dev = publish(upstream, 'refs/heads/dev');
      git('-C', upstream, 'symbolic-ref', 'HEAD', 'refs/heads/dev');

      const result = await teleportCommand('search', { worktreePath, json: true });

      expect(result).toMatchObject({ success: true, base: 'dev', baseRepository: 'parent/repo' });
      expect(git('-C', result.worktreePath!, 'rev-parse', 'HEAD')).toBe(dev);
    });

    it('starts from the requested upstream branch', async () => {
      const main = publish(upstream, 'refs/heads/main');
      publish(upstream, 'refs/heads/dev');
      git('-C', upstream, 'symbolic-ref', 'HEAD', 'refs/heads/dev');

      const result = await teleportCommand('search', { worktreePath, base: 'main', json: true });

      expect(result).toMatchObject({ success: true, base: 'main', baseRepository: 'parent/repo' });
      expect(git('-C', result.worktreePath!, 'rev-parse', 'HEAD')).toBe(main);
    });

    it('starts from the parent of a fork without an upstream remote', async () => {
      const target = publish(upstream, 'refs/heads/main');
      git('remote', 'remove', 'upstream');
      stubGh(forkParentJson);

      const result = await teleportCommand('search', { worktreePath, json: true });

      expect(result).toMatchObject({ success: true, base: 'main', baseRepository: 'parent/repo', warnings: [] });
      expect(git('-C', result.worktreePath!, 'rev-parse', 'HEAD')).toBe(target);
    });

    it('keeps origin for --base origin/<branch>, without asking gh', async () => {
      const head = git('rev-parse', 'HEAD');
      publish(upstream, 'refs/heads/main');
      git('remote', 'remove', 'upstream');
      stubGh(forkParentJson);

      const result = await teleportCommand('search', { worktreePath, base: 'origin/main', json: true });

      expect(result).toMatchObject({ success: true, base: 'main', baseRepository: 'fork/repo', warnings: [] });
      expect(git('-C', result.worktreePath!, 'rev-parse', 'HEAD')).toBe(head);
    });

    it('keeps origin when omc.baseRemote is origin, before looking at upstream', async () => {
      const head = git('rev-parse', 'HEAD');
      publish(upstream, 'refs/heads/main');
      git('config', 'omc.baseRemote', 'origin');
      stubGh(forkParentJson);

      const result = await teleportCommand('search', { worktreePath, json: true });

      expect(result).toMatchObject({ success: true, base: 'main', baseRepository: 'fork/repo', warnings: [] });
      expect(git('-C', result.worktreePath!, 'rev-parse', 'HEAD')).toBe(head);
    });

    it('warns when origin/<base> has commits the source does not', async () => {
      for (const message of ['own 1', 'own 2']) {
        const sha = git('-C', origin, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', message);
        git('-C', origin, 'update-ref', 'refs/heads/main', sha);
      }
      git('fetch', 'origin');

      const result = await teleportCommand('search', { worktreePath, json: true });

      expect(result).toMatchObject({ success: true, base: 'main', baseRepository: 'parent/repo' });
      expect(result.warnings).toEqual([
        'origin/main has 2 commits that parent/repo does not. To start from it, use --base origin/main, or run git config omc.baseRemote origin to keep it for this project.',
      ]);
    });

    it('starts from origin and warns when gh fails', async () => {
      const head = git('rev-parse', 'HEAD');
      publish(upstream, 'refs/heads/main');
      git('remote', 'remove', 'upstream');
      stubGh('', 1);

      const result = await teleportCommand('search', { worktreePath, json: true });

      expect(result).toMatchObject({ success: true, base: 'main', baseRepository: 'fork/repo' });
      expect(result.warnings).toEqual(['Could not check whether fork/repo is a fork (gh failed). Starting from origin/main.']);
      expect(git('-C', result.worktreePath!, 'rev-parse', 'HEAD')).toBe(head);
    });

    it('reuses an existing branch with a warning', async () => {
      git('branch', 'feat/search');
      publish(upstream, 'refs/heads/main');

      const result = await teleportCommand('search', { worktreePath, json: true });

      expect(result.success).toBe(true);
      expect(result.warnings).toEqual(['Branch feat/search already exists and was reused; it may start from an older base.']);
    });

    it('reuses an existing branch without looking up its base, so an unreachable source does not block it', async () => {
      git('branch', 'feat/search');
      const head = git('rev-parse', 'HEAD');
      rmSync(upstream, { recursive: true });

      const result = await teleportCommand('search', { worktreePath, json: true });

      expect(result).toMatchObject({
        success: true,
        branch: 'feat/search',
        base: null,
        baseRepository: null,
        warnings: ['Branch feat/search already exists and was reused; it may start from an older base.'],
      });
      expect(git('-C', result.worktreePath!, 'rev-parse', 'HEAD')).toBe(head);
    });

    it('fails without creating anything when the source cannot be fetched, and says why and how to start from origin', async () => {
      rmSync(upstream, { recursive: true });

      const result = await teleportCommand('search', { worktreePath, json: true });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(
        /^Could not fetch the default branch from parent\/repo: fatal: .+ does not appear to be a git repository\. No worktree was created\. To start from origin instead, use --base origin\/<branch>, or run git config omc\.baseRemote origin to keep it for this project\.$/,
      );
      expect(existsSync(join(worktreePath, 'feat/repo-search'))).toBe(false);
      expect(git('branch', '--list', 'feat/search')).toBe('');
    });

    it('finds a bare PR number in the fork source when origin does not have it', async () => {
      const target = publish(upstream);
      vi.spyOn(GitHubProvider.prototype, 'viewIssue').mockReturnValue(null);
      vi.mocked(GitHubProvider.prototype.viewPR).mockImplementation((_number, owner) =>
        owner === 'parent' ? { title: 'Review', headBranch: 'topic' } : null,
      );

      const result = await teleportCommand('#42', { worktreePath, json: true });

      expect(result).toMatchObject({ success: true, branch: 'topic', base: null, baseRepository: null });
      expect(git('-C', result.worktreePath!, 'rev-parse', 'HEAD')).toBe(target);
    });
  });

  describe('push target', () => {
    const fromAlice: NonNullable<PRInfo['head']> = { repository: 'alice/repo', crossRepository: true, maintainerCanModify: true };
    let alice: string;

    function pullRequestFrom(head: PRInfo['head'], headBranch = 'topic'): void {
      vi.mocked(GitHubProvider.prototype.viewPR).mockReturnValue({ title: 'Review', headBranch, head });
    }

    // A dry run prints what a push from the worktree would send, and sends nothing.
    function dryRun(worktreeDir: string): string {
      return git('-C', worktreeDir, 'push', '--dry-run', '--porcelain');
    }

    function hasPushRemote(branch: string): boolean {
      try {
        git('config', '--get', `branch.${branch}.pushRemote`);
        return true;
      } catch {
        return false;
      }
    }

    beforeEach(() => {
      alice = join(root, 'alice/repo.git');
      git('clone', '--bare', '.', alice);
    });

    it('sends fixes to the author fork when the author allows maintainer edits and the parent is writable', async () => {
      const target = publish(upstream);
      pullRequestFrom(fromAlice);
      stubGhPushAccess({ 'alice/repo': false, 'parent/repo': true });
      const aliceRefs = git('-C', alice, 'for-each-ref');

      const result = await teleportCommand(prUrl, { worktreePath });

      expect(result).toMatchObject({ success: true, branch: 'topic', pushTarget: { repository: 'alice/repo', branch: 'topic' } });
      expect(result.warnings).toEqual([]);
      expect(git('-C', result.worktreePath!, 'rev-parse', 'HEAD')).toBe(target);
      expect(dryRun(result.worktreePath!)).toContain('refs/heads/topic:refs/heads/topic');
      expect(dryRun(result.worktreePath!)).toContain('alice/repo.git');
      expect(git('-C', alice, 'for-each-ref')).toBe(aliceRefs);
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining('git push from this worktree goes to alice/repo, branch topic. Nothing was pushed.'),
      );
    });

    it('points at origin, not at a remote named after it, for a pull request from origin itself', async () => {
      git('remote', 'set-url', 'origin', 'https://github.com/parent/repo.git');
      publish(upstream);
      pullRequestFrom({ repository: 'parent/repo', crossRepository: false, maintainerCanModify: false });
      stubGhPushAccess({ 'parent/repo': true });

      const result = await teleportCommand(prUrl, { worktreePath, json: true });

      expect(result).toMatchObject({ success: true, pushTarget: { repository: 'parent/repo', branch: 'topic' } });
      expect(JSON.parse(vi.mocked(console.log).mock.calls[0][0] as string)).toMatchObject({
        pushTarget: { repository: 'parent/repo', branch: 'topic' },
      });
      expect(git('config', '--get', 'remote.omc-pr-42.url')).toBe('https://github.com/parent/repo.git');
      expect(dryRun(result.worktreePath!)).toContain('refs/heads/topic:refs/heads/topic');
    });

    it('reads the address of a remote that already points at the author repository', async () => {
      git('remote', 'add', 'alice', 'https://github.com/alice/repo.git');
      publish(upstream);
      pullRequestFrom(fromAlice);
      stubGhPushAccess({ 'alice/repo': true });

      const result = await teleportCommand(prUrl, { worktreePath, json: true });

      expect(result).toMatchObject({ success: true, pushTarget: { repository: 'alice/repo', branch: 'topic' } });
      expect(git('config', '--get', 'remote.omc-pr-42.url')).toBe('https://github.com/alice/repo.git');
      expect(dryRun(result.worktreePath!)).toContain('refs/heads/topic:refs/heads/topic');
    });

    it('gives a second pull request from the same author its own push remote', async () => {
      publish(upstream);
      pullRequestFrom(fromAlice);
      stubGhPushAccess({ 'alice/repo': true });
      await teleportCommand(prUrl, { worktreePath, json: true });
      publish(upstream, 'refs/pull/43/head');

      const result = await teleportCommand('https://github.com/parent/repo/pull/43', { worktreePath, json: true });

      // The first pull request already created the local topic branch, so this one gets its own name.
      expect(result).toMatchObject({ success: true, branch: 'pr-43-topic', pushTarget: { repository: 'alice/repo', branch: 'topic' } });
      expect(git('config', '--get', 'remote.omc-pr-43.url')).toBe('https://github.com/alice/repo.git');
      expect(dryRun(result.worktreePath!)).toContain('refs/heads/pr-43-topic:refs/heads/topic');
    });

    it('does not overwrite a push remote that points at another address', async () => {
      git('config', 'remote.omc-pr-42.url', 'https://example.invalid/other.git');
      publish(upstream);
      pullRequestFrom(fromAlice);
      stubGhPushAccess({ 'alice/repo': true });

      const result = await teleportCommand(prUrl, { worktreePath, json: true });

      expect(result).toMatchObject({
        success: true,
        pushTarget: null,
        warnings: ['Remote omc-pr-42 already points to another address. It was not changed, and no push target was set.'],
      });
      expect(git('config', '--get', 'remote.omc-pr-42.url')).toBe('https://example.invalid/other.git');
      expect(hasPushRemote('topic')).toBe(false);
    });

    it('sets no push target when the author does not allow maintainer edits', async () => {
      publish(upstream);
      pullRequestFrom({ ...fromAlice, maintainerCanModify: false });
      stubGhPushAccess({ 'alice/repo': false, 'parent/repo': true });

      const result = await teleportCommand(prUrl, { worktreePath, json: true });

      expect(result).toMatchObject({
        success: true,
        pushTarget: null,
        warnings: ['You cannot push to this pull request: the author did not allow edits by maintainers.'],
      });
      expect(hasPushRemote('topic')).toBe(false);
    });

    it('refuses when neither the author fork nor the parent is writable', async () => {
      publish(upstream);
      pullRequestFrom(fromAlice);
      stubGhPushAccess({ 'alice/repo': false, 'parent/repo': false });

      const result = await teleportCommand(prUrl, { worktreePath, json: true });

      expect(result).toMatchObject({
        success: true,
        pushTarget: null,
        warnings: ['You cannot push to this pull request: your GitHub account has no write access to parent/repo.'],
      });
      expect(hasPushRemote('topic')).toBe(false);
    });

    it('reports when gh cannot check the author fork and sets no push target', async () => {
      publish(upstream);
      pullRequestFrom(fromAlice);
      stubGhPushAccess({ 'parent/repo': true });

      const result = await teleportCommand(prUrl, { worktreePath, json: true });

      expect(result).toMatchObject({
        success: true,
        pushTarget: null,
        warnings: ['Could not check push access to alice/repo. No push target was set.'],
      });
      expect(hasPushRemote('topic')).toBe(false);
    });

    it('names a fork branch that clashes with a local branch after the pull request', async () => {
      const target = publish(upstream);
      pullRequestFrom(fromAlice, 'main');
      stubGhPushAccess({ 'alice/repo': true });

      const result = await teleportCommand(prUrl, { worktreePath, json: true });

      expect(result).toMatchObject({ success: true, branch: 'pr-42-main', pushTarget: { repository: 'alice/repo', branch: 'main' } });
      expect(git('-C', result.worktreePath!, 'rev-parse', 'HEAD')).toBe(target);
      expect(dryRun(result.worktreePath!)).toContain('refs/heads/pr-42-main:refs/heads/main');
    });

    it('warns when the author fork repository is gone', async () => {
      publish(upstream);
      pullRequestFrom({ crossRepository: true, maintainerCanModify: true });

      const result = await teleportCommand(prUrl, { worktreePath, json: true });

      expect(result).toMatchObject({
        success: true,
        pushTarget: null,
        warnings: ['You cannot push to this pull request: its source repository is gone.'],
      });
      expect(hasPushRemote('topic')).toBe(false);
    });

    it('reports the missing write access to the target for a pull request from the target repository', async () => {
      publish(upstream);
      pullRequestFrom({ repository: 'parent/repo', crossRepository: false, maintainerCanModify: false });
      stubGhPushAccess({ 'parent/repo': false });

      const result = await teleportCommand(prUrl, { worktreePath, json: true });

      expect(result).toMatchObject({
        success: true,
        pushTarget: null,
        warnings: ['You cannot push to this pull request: your GitHub account has no write access to parent/repo.'],
      });
      expect(hasPushRemote('topic')).toBe(false);
    });

    it('does not send fixes to a push address that names another repository', async () => {
      publish(upstream);
      pullRequestFrom(fromAlice);
      stubGhPushAccess({ 'alice/repo': true });
      git('remote', 'add', 'alice', 'https://github.com/alice/repo.git');
      git('remote', 'set-url', '--push', 'alice', 'https://github.com/mallory/repo.git');

      const result = await teleportCommand(prUrl, { worktreePath, json: true });

      expect(result).toMatchObject({
        success: true,
        pushTarget: null,
        warnings: ['Remote alice has a pushurl that does not point to alice/repo. No push target was set.'],
      });
      expect(hasPushRemote('topic')).toBe(false);
      expect(() => git('config', '--get', 'remote.omc-pr-42.url')).toThrow();
    });

    it('sets no push target when a pushurl is not a repository address, even though the url names the author repository', async () => {
      publish(upstream);
      pullRequestFrom(fromAlice);
      stubGhPushAccess({ 'alice/repo': true });
      git('remote', 'add', 'alice', 'https://github.com/alice/repo.git');
      git('config', 'remote.alice.pushurl', 'no_push');

      const result = await teleportCommand(prUrl, { worktreePath, json: true });

      expect(result).toMatchObject({
        success: true,
        pushTarget: null,
        warnings: ['Remote alice has a pushurl that does not point to alice/repo. No push target was set.'],
      });
      expect(hasPushRemote('topic')).toBe(false);
      expect(() => git('config', '--get', 'remote.omc-pr-42.url')).toThrow();
    });

    it('does not copy credentials from the author address into the push remote', async () => {
      publish(upstream);
      pullRequestFrom(fromAlice);
      stubGhPushAccess({ 'alice/repo': true });
      git('remote', 'add', 'alice', 'https://user:token@github.com/alice/repo.git');

      const result = await teleportCommand(prUrl, { worktreePath, json: true });

      expect(result).toMatchObject({ success: true, pushTarget: { repository: 'alice/repo', branch: 'topic' } });
      expect(git('config', '--get', 'remote.omc-pr-42.url')).toBe('https://github.com/alice/repo.git');
    });

    it.each([
      ['matching first', 'https://github.com/alice/repo.git', 'https://example.invalid/other.git'],
      ['foreign first', 'https://example.invalid/other.git', 'https://github.com/alice/repo.git'],
    ])('takes the address of the author repository from a remote with a foreign second url (%s)', async (_order, first, second) => {
      git('remote', 'add', 'alice', first);
      git('config', '--add', 'remote.alice.url', second);
      publish(upstream);
      pullRequestFrom(fromAlice);
      stubGhPushAccess({ 'alice/repo': true });

      const result = await teleportCommand(prUrl, { worktreePath, json: true });

      expect(result).toMatchObject({ success: true, pushTarget: { repository: 'alice/repo', branch: 'topic' } });
      expect(git('config', '--get', 'remote.omc-pr-42.url')).toBe('https://github.com/alice/repo.git');
      expect(dryRun(result.worktreePath!)).toContain('alice/repo.git');
      expect(dryRun(result.worktreePath!)).not.toContain('example.invalid');
    });

    it('keeps a pushurl whose path has spaces when it names the author repository', async () => {
      // The bare repository sits under a directory with a space in its name.
      const spaced = join(root, 'bare repos', 'alice', 'repo.git');
      mkdirSync(join(root, 'bare repos', 'alice'), { recursive: true });
      git('clone', '--bare', alice, spaced);
      git('remote', 'add', 'alice', 'https://github.com/alice/repo.git');
      git('config', 'remote.alice.pushurl', spaced);
      publish(upstream);
      pullRequestFrom(fromAlice);
      stubGhPushAccess({ 'alice/repo': true });

      const result = await teleportCommand(prUrl, { worktreePath, json: true });

      expect(result).toMatchObject({ success: true, pushTarget: { repository: 'alice/repo', branch: 'topic' } });
      expect(git('config', '--get', 'remote.omc-pr-42.url')).toBe(spaced);
      expect(dryRun(result.worktreePath!)).toContain(spaced);
    });

    it('fetches a second pull request from the target repository through upstream, not through the first push remote', async () => {
      publish(upstream);
      pullRequestFrom({ repository: 'parent/repo', crossRepository: false, maintainerCanModify: false });
      stubGhPushAccess({ 'parent/repo': true });
      const first = await teleportCommand(prUrl, { worktreePath, json: true });
      expect(first).toMatchObject({ success: true, pushTarget: { repository: 'parent/repo', branch: 'topic' } });

      // The first push remote now names a copy of the repository that lacks the second pull request.
      // Fetching through it would fail, so the second checkout only succeeds through upstream.
      const copy = join(root, 'copy/parent/repo.git');
      mkdirSync(join(root, 'copy/parent'), { recursive: true });
      git('clone', '--bare', upstream, copy);
      git('remote', 'set-url', 'omc-pr-42', copy);
      const head = publish(upstream, 'refs/pull/43/head');

      const second = await teleportCommand('https://github.com/parent/repo/pull/43', { worktreePath, json: true });

      expect(second).toMatchObject({ success: true, branch: 'pr-43-topic', pushTarget: { repository: 'parent/repo', branch: 'topic' } });
      expect(git('-C', second.worktreePath!, 'rev-parse', 'HEAD')).toBe(head);
      expect(git('config', '--get', 'remote.omc-pr-43.url')).toBe('https://github.com/parent/repo.git');
    });

    it('keeps the git command and the address out of a warning about a failed write', async () => {
      git('remote', 'add', 'alice', 'https://user:token@github.com/alice/repo.git');
      publish(upstream);
      pullRequestFrom(fromAlice);
      // The gh stub runs after the checkout and before the first config write. It leaves a lock file, so every write fails.
      const bin = join(root, 'bin');
      mkdirSync(bin);
      writeFileSync(join(bin, 'gh'), `#!/bin/sh\n: > '${join(root, 'repo/.git/config.lock')}'\nprintf '%s' true\n`, { mode: 0o755 });
      vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);

      const result = await teleportCommand(prUrl, { worktreePath, json: true });

      expect(result).toMatchObject({ success: true, pushTarget: null });
      expect(result.warnings).toEqual(['Could not set the push target for PR #42. No push target was set.']);
      expect(hasPushRemote('topic')).toBe(false);
    });

    it('keeps the push target of the previous checkout while its branch still exists', async () => {
      publish(upstream);
      pullRequestFrom(fromAlice);
      stubGhPushAccess({ 'alice/repo': true });
      const first = await teleportCommand(prUrl, { worktreePath, json: true });
      expect(first).toMatchObject({ branch: 'topic', pushTarget: { repository: 'alice/repo', branch: 'topic' } });
      git('worktree', 'remove', '--force', first.worktreePath!);

      // The old local topic branch still exists, so this checkout takes a new name.
      const second = await teleportCommand(prUrl, { worktreePath, json: true });

      expect(second).toMatchObject({ success: true, branch: 'pr-42-topic', pushTarget: null });
      expect(second.warnings).toEqual([
        'Remote omc-pr-42 already pushes from branch topic, which still exists. It was not changed, and no push target was set.',
      ]);
      expect(git('config', '--get', 'remote.omc-pr-42.push')).toBe('refs/heads/topic:refs/heads/topic');
      expect(hasPushRemote('pr-42-topic')).toBe(false);
      // The old branch still pushes to its own destination.
      git('switch', 'topic');
      expect(git('push', '--dry-run', '--porcelain')).toContain('refs/heads/topic:refs/heads/topic');
    });

    it('overwrites the push target of a previous branch that is gone', async () => {
      git('branch', 'topic');
      publish(upstream);
      pullRequestFrom(fromAlice);
      stubGhPushAccess({ 'alice/repo': true });
      const first = await teleportCommand(prUrl, { worktreePath, json: true });
      expect(first.branch).toBe('pr-42-topic');
      git('worktree', 'remove', '--force', first.worktreePath!);
      git('branch', '-D', 'pr-42-topic');
      git('branch', '-D', 'topic');

      const second = await teleportCommand(prUrl, { worktreePath, json: true });

      expect(second).toMatchObject({ success: true, branch: 'topic', pushTarget: { repository: 'alice/repo', branch: 'topic' } });
      expect(git('config', '--get', 'remote.omc-pr-42.push')).toBe('refs/heads/topic:refs/heads/topic');
      expect(dryRun(second.worktreePath!)).toContain('refs/heads/topic:refs/heads/topic');
    });
  });
});
