import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync, readFileSync, realpathSync } from 'fs';
import { dirname, join } from 'path';
import { homedir, tmpdir } from 'os';
import { execFileSync } from 'child_process';
import {
  createWorkerWorktree,
  ensureWorkerWorkspaceCopies,
  getBranchName,
  removeWorkerWorktree,
  cleanupTeamWorktrees,
} from '../git-worktree.js';
import { installPostToolUseHook } from '../worker-commit-cadence.js';
import type { WorkspaceRepo } from '../../lib/workspace-copies.js';

const teamName = 'settings-local-wt';
const settingsRelPath = join('.claude', 'settings.local.json');

describe('worker worktree removal and .claude/settings.local.json', () => {
  let repoDir: string;
  let savedPreserveDirty: string | undefined;

  beforeEach(() => {
    savedPreserveDirty = process.env.OMC_PRESERVE_DIRTY;
    delete process.env.OMC_PRESERVE_DIRTY;
    repoDir = mkdtempSync(join(tmpdir(), 'git-worktree-settings-local-'));
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'pipe' });
    writeFileSync(join(repoDir, 'README.md'), '# Test\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir, stdio: 'pipe' });
  });

  afterEach(() => {
    try {
      cleanupTeamWorktrees(teamName, repoDir);
    } catch { /* ignore */ }
    rmSync(repoDir, { recursive: true, force: true });
    if (savedPreserveDirty === undefined) delete process.env.OMC_PRESERVE_DIRTY;
    else process.env.OMC_PRESERVE_DIRTY = savedPreserveDirty;
  });

  function writeSettings(wtPath: string, content: string): string {
    const file = join(wtPath, settingsRelPath);
    mkdirSync(join(wtPath, '.claude'), { recursive: true });
    writeFileSync(file, content, 'utf-8');
    return file;
  }

  it('removes a clean worktree whose settings.local.json holds only the hook leftover', () => {
    const info = createWorkerWorktree(teamName, 'worker-leftover', repoDir);
    writeSettings(info.path, '{"hooks":{"PostToolUse":[]}}\n');

    expect(() => removeWorkerWorktree(teamName, 'worker-leftover', repoDir)).not.toThrow();
    expect(existsSync(info.path)).toBe(false);
  });

  it('removes a clean worktree whose settings.local.json holds only the installed auto-commit hook', async () => {
    const info = createWorkerWorktree(teamName, 'worker-installed-hook', repoDir);
    const file = join(info.path, settingsRelPath);
    await installPostToolUseHook(info.path, 'worker-installed-hook');
    expect(readFileSync(file, 'utf-8')).toContain('auto-commit by worker worker-installed-hook');

    expect(() => removeWorkerWorktree(teamName, 'worker-installed-hook', repoDir)).not.toThrow();
    expect(existsSync(info.path)).toBe(false);
  });

  it('keeps the worktree and the file when a user hook shares settings.local.json with the installed auto-commit hook', async () => {
    const info = createWorkerWorktree(teamName, 'worker-shared-file', repoDir);
    const file = writeSettings(info.path, '{"hooks":{"PostToolUse":[{"matcher":"Write|Edit|MultiEdit","hooks":[{"type":"command","command":"echo user"}]}]}}\n');
    await installPostToolUseHook(info.path, 'worker-shared-file');
    const content = readFileSync(file, 'utf-8');
    expect(content).toContain('echo user');
    expect(content).toContain('auto-commit by worker worker-shared-file');

    expect(() => removeWorkerWorktree(teamName, 'worker-shared-file', repoDir)).toThrow(/worktree_dirty/);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, 'utf-8')).toBe(content);
  });

  it('keeps the worktree and the file when settings.local.json holds the user own settings', () => {
    const info = createWorkerWorktree(teamName, 'worker-user-settings', repoDir);
    const content = '{"permissions":{"allow":["Bash(npm test:*)"]}}\n';
    const file = writeSettings(info.path, content);

    expect(() => removeWorkerWorktree(teamName, 'worker-user-settings', repoDir)).toThrow(/worktree_dirty/);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, 'utf-8')).toBe(content);
  });

  it('keeps the file when the OMC leftover sits beside other keys the user wrote', () => {
    const info = createWorkerWorktree(teamName, 'worker-mixed-keys', repoDir);
    const content = '{"hooks":{"PostToolUse":[]},"model":"sonnet"}\n';
    const file = writeSettings(info.path, content);

    expect(() => removeWorkerWorktree(teamName, 'worker-mixed-keys', repoDir)).toThrow(/worktree_dirty/);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, 'utf-8')).toBe(content);
  });

  it('keeps the file when a user hook is listed in PostToolUse', () => {
    const info = createWorkerWorktree(teamName, 'worker-user-hook', repoDir);
    const content = '{"hooks":{"PostToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"echo user"}]}]}}\n';
    const file = writeSettings(info.path, content);

    expect(() => removeWorkerWorktree(teamName, 'worker-user-hook', repoDir)).toThrow(/worktree_dirty/);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, 'utf-8')).toBe(content);
  });
});

describe('worker folder with copies and its .claude/settings.local.json', () => {
  const folderTeam = 'settings-local-folder';
  const folderWorker = 'folder-worker';
  const branch = getBranchName(folderTeam, folderWorker);
  const envNames = ['HOME', 'USERPROFILE', 'OMC_STATE_DIR', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CEILING_DIRECTORIES'];
  const identity = {
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const savedEnv = new Map<string, string | undefined>();
  let base: string;
  let ws: string;

  function git(cwd: string, args: string[]): void {
    execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, ...identity } });
  }

  function initRepo(dir: string): void {
    mkdirSync(dir);
    git(dir, ['init', '-q']);
    writeFileSync(join(dir, 'README.md'), '# Test\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'Initial commit']);
  }

  function repos(): WorkspaceRepo[] {
    return [
      { name: 'backend', repoRoot: join(ws, 'backend') },
      { name: 'frontend', repoRoot: join(ws, 'frontend') },
    ];
  }

  function branchExists(repoRoot: string): boolean {
    try {
      git(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
      return true;
    } catch {
      return false;
    }
  }

  beforeEach(() => {
    for (const name of envNames) savedEnv.set(name, process.env[name]);
    // A folder under the home, not under the temp folder: OMC ignores a workspace marker that sits under the temp folder.
    base = realpathSync.native(mkdtempSync(join(homedir(), 'settings-local-folder-')));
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
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    savedEnv.clear();
    rmSync(base, { recursive: true, force: true });
  });

  it('keeps the folder, its copies and the file when the file holds the user own settings', () => {
    const info = ensureWorkerWorkspaceCopies(folderTeam, folderWorker, ws, repos(), { mode: 'named' });
    const file = join(info.path, settingsRelPath);
    mkdirSync(join(info.path, '.claude'));
    const content = '{"permissions":{"allow":["Bash(npm test:*)"]}}\n';
    writeFileSync(file, content, 'utf-8');

    expect(() => removeWorkerWorktree(folderTeam, folderWorker, ws, ws)).toThrow(/^worktree_dirty: /);
    expect(readFileSync(file, 'utf-8')).toBe(content);
    expect(existsSync(info.path)).toBe(true);
    for (const member of info.members ?? []) {
      expect(existsSync(member.path)).toBe(true);
      expect(branchExists(member.repoRoot)).toBe(true);
    }
  });

  it('removes the folder when its file holds only the installed OMC hook', async () => {
    const info = ensureWorkerWorkspaceCopies(folderTeam, folderWorker, ws, repos(), { mode: 'named' });
    await installPostToolUseHook(info.path, folderWorker);
    expect(readFileSync(join(info.path, settingsRelPath), 'utf-8')).toContain('auto-commit by worker folder-worker');

    expect(() => removeWorkerWorktree(folderTeam, folderWorker, ws, ws)).not.toThrow();
    expect(existsSync(info.path)).toBe(false);
    for (const member of info.members ?? []) {
      expect(existsSync(member.path)).toBe(false);
    }
  });

  it('removes the folder when its file holds an empty object', () => {
    const info = ensureWorkerWorkspaceCopies(folderTeam, folderWorker, ws, repos(), { mode: 'named' });
    mkdirSync(join(info.path, '.claude'));
    writeFileSync(join(info.path, settingsRelPath), '{}\n', 'utf-8');

    expect(() => removeWorkerWorktree(folderTeam, folderWorker, ws, ws)).not.toThrow();
    expect(existsSync(info.path)).toBe(false);
  });

  it('removes a copy whose settings.local.json holds an empty object', () => {
    const info = ensureWorkerWorkspaceCopies(folderTeam, folderWorker, ws, repos(), { mode: 'named' });
    const backendCopy = join(info.path, 'backend');
    mkdirSync(join(backendCopy, '.claude'));
    writeFileSync(join(backendCopy, settingsRelPath), '{}\n', 'utf-8');

    expect(() => removeWorkerWorktree(folderTeam, folderWorker, ws, ws)).not.toThrow();
    expect(existsSync(info.path)).toBe(false);
    expect(branchExists(join(ws, 'backend'))).toBe(false);
  });
});
