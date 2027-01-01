import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { homedir } from 'os';
import {
  ensureWorkerWorkspaceCopies,
  getBranchName,
  getWorktreePath,
  listTeamWorktrees,
  removeWorkerWorktree,
  workerWorktreeHead,
} from '../git-worktree.js';
import type { WorkspaceRepo } from '../../lib/workspace-copies.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';

const teamName = 'ws-team';
const workerName = 'worker1';
const identity = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe', env: { ...process.env, ...identity } }).trim();
}

function commitAll(dir: string, message: string): void {
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', message]);
}

function initRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  writeFileSync(join(dir, 'README.md'), '# Test\n');
  commitAll(dir, 'Initial commit');
  return realpathSync.native(dir);
}

function branchExists(repo: string, branch: string): boolean {
  try {
    git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

/** Forward slashes, the form git prints on every platform, so paths compare the same on Windows. */
function toPosixPath(path: string): string {
  return path.replace(/\\/g, '/');
}

function registeredWorktrees(repo: string): string[] {
  return git(repo, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => toPosixPath(line.slice('worktree '.length)));
}

describe('worker folder with one copy per repository of a workspace', () => {
  let base: string;
  let ws: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousStateDir: string | undefined;
  let previousGitConfigGlobal: string | undefined;
  let previousGitConfigSystem: string | undefined;
  let previousGitCeilingDirectories: string | undefined;

  function repos(): WorkspaceRepo[] {
    return [
      { name: 'backend', repoRoot: join(ws, 'backend') },
      { name: 'frontend', repoRoot: join(ws, 'frontend') },
    ];
  }

  beforeEach(() => {
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousStateDir = process.env.OMC_STATE_DIR;
    previousGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    previousGitConfigSystem = process.env.GIT_CONFIG_SYSTEM;
    previousGitCeilingDirectories = process.env.GIT_CEILING_DIRECTORIES;
    // A folder of its own under the home, not under the temp folder: OMC treats the temp folder as a sensitive location and
    // would ignore the workspace marker. HOME and USERPROFILE point at the same folder, so state without a workspace anchor
    // stays inside it and is removed with it.
    base = realpathSync.native(mkdtempSync(join(homedir(), 'git-worktree-workspace-')));
    process.env.HOME = base;
    process.env.USERPROFILE = base;
    // Git reads no host or global configuration, and stops at the home folder when it walks up from the workspace.
    process.env.GIT_CONFIG_GLOBAL = join(base, 'gitconfig');
    process.env.GIT_CONFIG_SYSTEM = join(base, 'gitconfig-system');
    process.env.GIT_CEILING_DIRECTORIES = dirname(base);
    delete process.env.OMC_STATE_DIR;
    ws = join(base, 'ws');
    mkdirSync(ws);
    writeFileSync(join(ws, '.omc-workspace'), '{}\n');
    initRepo(join(ws, 'backend'));
    initRepo(join(ws, 'frontend'));
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    if (previousGitConfigGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previousGitConfigGlobal;
    if (previousGitConfigSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM;
    else process.env.GIT_CONFIG_SYSTEM = previousGitConfigSystem;
    if (previousGitCeilingDirectories === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previousGitCeilingDirectories;
    rmSync(base, { recursive: true, force: true });
  });

  it('named mode gives each repository a worktree on the worker branch and records the copies as members', () => {
    const info = ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'named' });

    expect(info.path).toBe(getWorktreePath(ws, teamName, workerName));
    expect(info.created).toBe(true);
    expect(info.branch).toBe(getBranchName(teamName, workerName));
    expect(info.members?.map((member) => member.name)).toEqual(['backend', 'frontend']);
    for (const member of info.members ?? []) {
      expect(member.path).toBe(join(info.path, member.name));
      expect(member.branch).toBe(getBranchName(teamName, workerName));
      expect(git(member.path, ['branch', '--show-current'])).toBe(getBranchName(teamName, workerName));
    }
    expect(listTeamWorktrees(teamName, ws)).toEqual([expect.objectContaining({ workerName, members: info.members })]);
  });

  it('detached mode leaves every copy detached and reports HEAD as the branch', () => {
    const info = ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'detached' });

    expect(info.branch).toBe('HEAD');
    expect(info.detached).toBe(true);
    for (const member of info.members ?? []) {
      expect(member.branch).toBeNull();
      expect(git(member.path, ['branch', '--show-current'])).toBe('');
    }
  });

  it('a dirty leader repository refuses the folder and names that repository', () => {
    writeFileSync(join(ws, 'frontend', 'draft.txt'), 'draft\n');

    expect(() => ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'named' }))
      .toThrow(/^leader_worktree_dirty: frontend: /);
    expect(existsSync(getWorktreePath(ws, teamName, workerName))).toBe(false);
    expect(listTeamWorktrees(teamName, ws)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('a copy that fails on the way leaves no folder, no branch and no entry', () => {
    const hook = join(ws, 'frontend', '.git', 'hooks', 'post-checkout');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);

    expect(() => ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'named' }))
      .toThrow(/^workspace_copy_failed: frontend/);
    expect(existsSync(getWorktreePath(ws, teamName, workerName))).toBe(false);
    expect(listTeamWorktrees(teamName, ws)).toEqual([]);
    for (const repo of repos()) {
      expect(branchExists(repo.repoRoot, getBranchName(teamName, workerName))).toBe(false);
      expect(registeredWorktrees(repo.repoRoot)).toHaveLength(1);
    }
  });

  it('a second call reuses a clean folder of the same copies', () => {
    const first = ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'named' });
    const again = ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'named' });

    expect(again.reused).toBe(true);
    expect(again.created).toBe(false);
    expect(again.members).toEqual(first.members);
  });

  it('reuse refuses a folder whose copy has uncommitted work', () => {
    const first = ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'named' });
    writeFileSync(join(first.path, 'frontend', 'draft.txt'), 'work\n');

    expect(() => ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'named' }))
      .toThrow(/^worktree_dirty: .*frontend has uncommitted changes/);
  });

  it('reuse refuses a folder that holds other repositories', () => {
    ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'named' });

    expect(() => ensureWorkerWorkspaceCopies(teamName, workerName, ws, [repos()[0]!], { mode: 'named' }))
      .toThrow(/^worktree_path_mismatch: /);
  });

  it('removal removes every copy, its branch and the folder, then forgets the worker', () => {
    const info = ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'named' });

    removeWorkerWorktree(teamName, workerName, ws, ws);

    expect(existsSync(info.path)).toBe(false);
    expect(listTeamWorktrees(teamName, ws)).toEqual([]);
    for (const member of info.members ?? []) {
      expect(existsSync(member.path)).toBe(false);
      expect(branchExists(member.repoRoot, getBranchName(teamName, workerName))).toBe(false);
      expect(registeredWorktrees(member.repoRoot)).not.toContain(toPosixPath(member.path));
    }
  });

  it('removal does not treat a .claude folder that holds only settings.local.json as dirty', () => {
    const info = ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'named' });
    mkdirSync(join(info.path, '.claude'), { recursive: true });
    writeFileSync(join(info.path, '.claude', 'settings.local.json'), '{}\n');

    expect(() => removeWorkerWorktree(teamName, workerName, ws, ws)).not.toThrow();
    expect(existsSync(info.path)).toBe(false);
    expect(listTeamWorktrees(teamName, ws)).toEqual([]);
    for (const member of info.members ?? []) {
      expect(existsSync(member.path)).toBe(false);
      expect(branchExists(member.repoRoot, getBranchName(teamName, workerName))).toBe(false);
    }
  });

  it('removal after a copy was deleted by hand removes the other copies, their branches and the folder', () => {
    const info = ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'named' });
    rmSync(join(info.path, 'frontend'), { recursive: true, force: true });

    expect(() => removeWorkerWorktree(teamName, workerName, ws, ws)).not.toThrow();
    expect(existsSync(info.path)).toBe(false);
    expect(listTeamWorktrees(teamName, ws)).toEqual([]);
    for (const member of info.members ?? []) {
      expect(existsSync(member.path)).toBe(false);
      expect(branchExists(member.repoRoot, getBranchName(teamName, workerName))).toBe(false);
      expect(registeredWorktrees(member.repoRoot)).not.toContain(toPosixPath(member.path));
    }
  });

  it('removal refuses a folder with a dirty copy and removes nothing', () => {
    const info = ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'named' });
    writeFileSync(join(info.path, 'frontend', 'draft.txt'), 'work\n');

    expect(() => removeWorkerWorktree(teamName, workerName, ws, ws))
      .toThrow(/^worktree_dirty: .*frontend has uncommitted changes/);
    for (const member of info.members ?? []) {
      expect(existsSync(member.path)).toBe(true);
      expect(branchExists(member.repoRoot, getBranchName(teamName, workerName))).toBe(true);
    }
    expect(listTeamWorktrees(teamName, ws)).toHaveLength(1);
  });

  it('removal refuses a copy whose branch holds a commit that no other branch (except omc-team/*), tag or remote has, and removes nothing', () => {
    const info = ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'named' });
    const backendCopy = join(info.path, 'backend');
    writeFileSync(join(backendCopy, 'feature.txt'), 'feature\n');
    commitAll(backendCopy, 'Worker change');

    expect(() => removeWorkerWorktree(teamName, workerName, ws, ws)).toThrow(/^worktree_unmerged: /);
    expect(existsSync(backendCopy)).toBe(true);
    expect(branchExists(join(ws, 'backend'), getBranchName(teamName, workerName))).toBe(true);
    expect(listTeamWorktrees(teamName, ws)).toHaveLength(1);
  });

  it('removal refuses a folder entry that is neither a copy nor OMC state', () => {
    const info = ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'named' });
    writeFileSync(join(info.path, 'notes.txt'), 'mine\n');

    expect(() => removeWorkerWorktree(teamName, workerName, ws, ws)).toThrow(/^worktree_dirty: .*notes\.txt/);
    expect(existsSync(join(info.path, 'backend'))).toBe(true);
    expect(existsSync(join(info.path, 'frontend'))).toBe(true);
  });

  it('removal refuses local files under the folder .omc', () => {
    const info = ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'named' });
    mkdirSync(join(info.path, '.omc', 'plans'), { recursive: true });
    writeFileSync(join(info.path, '.omc', 'plans', 'login.md'), 'plan\n');

    expect(() => removeWorkerWorktree(teamName, workerName, ws, ws)).toThrow(/^worktree_dirty: .*\.omc\/plans\/login\.md/);
    expect(existsSync(join(info.path, 'backend'))).toBe(true);
  });

  it('removal of a folder that was never recorded, outside git, is not an error', () => {
    const plain = join(base, 'plain');
    mkdirSync(plain);

    expect(() => removeWorkerWorktree(teamName, workerName, plain, plain)).not.toThrow();
  });

  it('workerWorktreeHead reads a copy but not the folder above the copies', () => {
    const info = ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'named' });

    expect(workerWorktreeHead(info.path)).toBeUndefined();
    expect(workerWorktreeHead(join(info.path, 'backend'))).toMatch(/^[0-9a-f]{40}$/);
  });

  it('linkNodeModules is off by default and links the installed packages of each copy when on', () => {
    mkdirSync(join(ws, 'backend', 'node_modules', 'left-pad'), { recursive: true });
    writeFileSync(join(ws, 'backend', 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1;\n');
    writeFileSync(join(ws, 'backend', 'package.json'), '{"name":"backend"}\n');
    writeFileSync(join(ws, 'backend', '.gitignore'), 'node_modules/\n');
    commitAll(join(ws, 'backend'), 'Add package');

    const plain = ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'named' });
    expect(existsSync(join(plain.path, 'backend', 'node_modules'))).toBe(false);
    removeWorkerWorktree(teamName, workerName, ws, ws);

    const linked = ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'named', linkNodeModules: true });
    expect(existsSync(join(linked.path, 'backend', 'node_modules', 'left-pad', 'index.js'))).toBe(true);
    expect(linked.packagesNotLinked).toBeUndefined();
  });

  it('linkNodeModules reports a workspace repository as not linked', () => {
    mkdirSync(join(ws, 'backend', 'node_modules', 'left-pad'), { recursive: true });
    writeFileSync(join(ws, 'backend', 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1;\n');
    writeFileSync(join(ws, 'backend', 'package.json'), '{"name":"backend","workspaces":["packages/*"]}\n');
    writeFileSync(join(ws, 'backend', '.gitignore'), 'node_modules/\n');
    commitAll(join(ws, 'backend'), 'Add workspaces');

    const info = ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'named', linkNodeModules: true });

    expect(info.packagesNotLinked).toBe('workspaces');
  });

  it('with OMC_STATE_DIR, a folder outside the workspace gets a marker with the workspace id from the leader marker', () => {
    process.env.OMC_STATE_DIR = join(base, 'state');
    writeFileSync(join(ws, '.omc-workspace'), '{"id":"acme"}\n');

    const info = ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'named' });

    expect(JSON.parse(readFileSync(join(info.path, '.omc-workspace'), 'utf-8'))).toEqual({ id: 'acme' });
  });

  it('with OMC_STATE_DIR and no id in the leader marker, the id is the workspace name and a short hash of its path', () => {
    process.env.OMC_STATE_DIR = join(base, 'state');

    const info = ensureWorkerWorkspaceCopies(teamName, workerName, ws, repos(), { mode: 'named' });
    const marker = JSON.parse(readFileSync(join(info.path, '.omc-workspace'), 'utf-8')) as { id: string };

    expect(marker.id).toMatch(/^ws-[0-9a-f]{16}$/);
  });

  it('with OMC_STATE_DIR, two workspace folders get two different state folders, neither the non-git one', () => {
    const state = join(base, 'state');
    const other = join(base, 'b', 'ws');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, '.omc-workspace'), '{}\n');

    const first = getOmcRoot(ws, { OMC_STATE_DIR: state });
    const second = getOmcRoot(other, { OMC_STATE_DIR: state });

    expect(first).not.toBe(second);
    for (const root of [first, second]) {
      expect(dirname(root)).toBe(state);
      expect(root.endsWith('non-git')).toBe(false);
    }
  });
});
