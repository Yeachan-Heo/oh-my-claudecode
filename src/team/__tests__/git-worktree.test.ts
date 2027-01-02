import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, readlinkSync, symlinkSync, lstatSync, unlinkSync, utimesSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import {
  createWorkerWorktree,
  removeWorkerWorktree,
  listTeamWorktrees,
  cleanupTeamWorktrees,
  ensureWorkerWorktree,
  installWorktreeRootAgents,
  restoreWorktreeRootAgents,
  prepareWorkerWorktreeForRemoval,
  workerWorktreeChanged,
  workerWorktreeChangesOutside,
  composeRootAgents,
  advanceWorkerWorktreeToBase,
  ensureWorkerWorkspaceCopies,
  getWorktreePath,
} from '../git-worktree.js';
import { generateWorkerOverlay } from '../worker-bootstrap.js';

// The host git configuration must not change what these tests see, as in external-push-guard.test.ts.
const NULL_CONFIG = process.platform === 'win32' ? 'NUL' : '/dev/null';
const savedGitEnv = {
  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM,
};
beforeAll(() => {
  process.env.GIT_CONFIG_GLOBAL = NULL_CONFIG;
  process.env.GIT_CONFIG_SYSTEM = NULL_CONFIG;
});
afterAll(() => {
  for (const [name, value] of Object.entries(savedGitEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const itPosix = process.platform === 'win32' ? it.skip : it;

describe('git-worktree', () => {
  let repoDir: string;
  const teamName = 'test-wt';

  beforeEach(() => {
    repoDir = mkdtempSync(join(tmpdir(), 'git-worktree-test-'));
    // Initialize a git repo with an initial commit
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'pipe' });
    writeFileSync(join(repoDir, 'README.md'), '# Test\n');
    writeFileSync(join(repoDir, 'AGENTS.md'), 'original instructions');
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir, stdio: 'pipe' });
  });

  afterEach(() => {
    // Clean up worktrees first (git needs this before rmSync)
    try {
      cleanupTeamWorktrees(teamName, repoDir);
    } catch { /* ignore */ }
    rmSync(repoDir, { recursive: true, force: true });
  });

  describe('createWorkerWorktree', () => {
    it('creates worktree at correct path', () => {
      const info = createWorkerWorktree(teamName, 'worker1', repoDir);

      expect(info.path).toContain(`.omc/team/${teamName}/worktrees/worker1`);
      expect(info.branch).toBe(`omc-team/${teamName}/worker1`);
      expect(info.workerName).toBe('worker1');
      expect(info.teamName).toBe(teamName);
      expect(existsSync(info.path)).toBe(true);
    });

    it('branch name is properly sanitized', () => {
      const info = createWorkerWorktree(teamName, 'worker-with-special', repoDir);
      expect(info.branch).toContain('omc-team/');
      expect(existsSync(info.path)).toBe(true);
    });

    it('handles recreation of stale worktree', () => {
      const info1 = createWorkerWorktree(teamName, 'worker1', repoDir);
      expect(existsSync(info1.path)).toBe(true);

      // Recreate the same worktree
      const info2 = createWorkerWorktree(teamName, 'worker1', repoDir);
      expect(existsSync(info2.path)).toBe(true);
      expect(info2.path).toBe(info1.path);
      expect(info2.created).toBe(false);
      expect(info2.reused).toBe(true);
    });

    it('rejects a stale plain directory instead of deleting files', () => {
      const stalePath = join(repoDir, '.omc', 'team', teamName, 'worktrees', 'worker-stale');
      rmSync(stalePath, { recursive: true, force: true });
      mkdirSync(stalePath, { recursive: true });
      writeFileSync(join(stalePath, 'orphan.txt'), 'orphaned state');

      expect(() => createWorkerWorktree(teamName, 'worker-stale', repoDir)).toThrow(/worktree_path_mismatch/);
      expect(existsSync(join(stalePath, 'orphan.txt'))).toBe(true);
    });

    it('plans detached worktrees under canonical native team path', () => {
      const info = ensureWorkerWorktree(teamName, 'worker-detached', repoDir, {
        mode: 'detached',
        requireCleanLeader: false,
      });

      expect(info?.path).toContain(`.omc/team/${teamName}/worktrees/worker-detached`);
      expect(info?.detached).toBe(true);
      expect(info?.created).toBe(true);
      expect(info?.reused).toBe(false);
    });

    it('ignores native .omc metadata when requiring a clean leader for multiple workers', () => {
      const first = ensureWorkerWorktree(teamName, 'worker-clean-1', repoDir, {
        mode: 'detached',
      });
      const second = ensureWorkerWorktree(teamName, 'worker-clean-2', repoDir, {
        mode: 'detached',
      });

      expect(first?.created).toBe(true);
      expect(second?.created).toBe(true);
      expect(existsSync(first!.path)).toBe(true);
      expect(existsSync(second!.path)).toBe(true);
    });

    it('preserves dirty existing worktrees', () => {
      const info = createWorkerWorktree(teamName, 'worker-dirty', repoDir);
      writeFileSync(join(info.path, 'dirty.txt'), 'dirty');

      expect(() => createWorkerWorktree(teamName, 'worker-dirty', repoDir)).toThrow(/worktree_dirty/);
      expect(existsSync(join(info.path, 'dirty.txt'))).toBe(true);
    });
  });

  describe('removeWorkerWorktree', () => {
    it('preserves dirty worktrees instead of force-removing them', () => {
      const info = createWorkerWorktree(teamName, 'dirty-worker', repoDir);
      writeFileSync(join(info.path, 'dirty.txt'), 'dirty');

      expect(() => removeWorkerWorktree(teamName, 'dirty-worker', repoDir)).toThrow(/worktree_dirty/);
      expect(existsSync(info.path)).toBe(true);
    });

    it('removes worktree and branch', () => {
      const info = createWorkerWorktree(teamName, 'worker1', repoDir);
      expect(existsSync(info.path)).toBe(true);

      removeWorkerWorktree(teamName, 'worker1', repoDir);

      // Worktree directory should be gone
      expect(existsSync(info.path)).toBe(false);

      // Branch should be deleted
      const branches = execFileSync('git', ['branch'], { cwd: repoDir, encoding: 'utf-8' });
      expect(branches).not.toContain('omc-team/');
    });

    it('throws and preserves metadata when git refuses to remove a registered worktree', () => {
      const workerName = 'locked-worker';
      const info = createWorkerWorktree(teamName, workerName, repoDir);
      execFileSync('git', ['worktree', 'lock', info.path], { cwd: repoDir, stdio: 'pipe' });

      expect(() => removeWorkerWorktree(teamName, workerName, repoDir)).toThrow(/worktree_remove_failed/);

      expect(existsSync(info.path)).toBe(true);
      expect(listTeamWorktrees(teamName, repoDir).map(w => w.workerName)).toContain(workerName);
      const worktreeList = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repoDir, encoding: 'utf-8' });
      expect(worktreeList).toContain(info.path);

      execFileSync('git', ['worktree', 'unlock', info.path], { cwd: repoDir, stdio: 'pipe' });
    });

    it('does not throw for non-existent worktree', () => {
      expect(() => removeWorkerWorktree(teamName, 'nonexistent', repoDir)).not.toThrow();
    });

    it('refuses a symlink at the canonical worker worktree path', () => {
      const workerName = 'worker-symlink';
      const worktreePath = join(repoDir, '.omc', 'team', teamName, 'worktrees', workerName);
      mkdirSync(join(repoDir, '.omc', 'team', teamName, 'worktrees'), { recursive: true });
      symlinkSync(repoDir, worktreePath, 'dir');

      expect(() => removeWorkerWorktree(teamName, workerName, repoDir)).toThrow(/worktree_path_is_symlink/);
      expect(existsSync(join(repoDir, 'README.md'))).toBe(true);
    });
  });



  describe('worktree root AGENTS.md lifecycle', () => {
    it('installs a managed overlay and removes it on cleanup when no root AGENTS.md existed', () => {
      rmSync(join(repoDir, 'AGENTS.md'));
      execFileSync('git', ['add', '-u', 'AGENTS.md'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Remove root agents'], { cwd: repoDir, stdio: 'pipe' });

      const info = createWorkerWorktree(teamName, 'worker-agents-new', repoDir);
      const agentsPath = join(info.path, 'AGENTS.md');
      expect(existsSync(agentsPath)).toBe(false);

      installWorktreeRootAgents(teamName, 'worker-agents-new', repoDir, info.path, 'managed overlay\n');
      expect(readFileSync(agentsPath, 'utf-8')).toBe('managed overlay\n');

      const restored = restoreWorktreeRootAgents(teamName, 'worker-agents-new', repoDir, info.path);
      expect(restored).toEqual({ restored: true });
      expect(existsSync(agentsPath)).toBe(false);
    });

    it('backs up an existing root AGENTS.md and restores it before removal', () => {
      writeFileSync(join(repoDir, 'AGENTS.md'), 'original root instructions\n');
      execFileSync('git', ['add', 'AGENTS.md'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Add root agents'], { cwd: repoDir, stdio: 'pipe' });
      const info = createWorkerWorktree(teamName, 'worker-agents-existing', repoDir);
      const agentsPath = join(info.path, 'AGENTS.md');

      installWorktreeRootAgents(teamName, 'worker-agents-existing', repoDir, info.path, 'managed overlay\n');
      expect(readFileSync(agentsPath, 'utf-8')).toBe(composeRootAgents('managed overlay\n', 'original root instructions\n'));

      removeWorkerWorktree(teamName, 'worker-agents-existing', repoDir);
      expect(existsSync(info.path)).toBe(false);
    });

    it('leaves the managed overlay and backup intact when other dirty edits block cleanup', () => {
      writeFileSync(join(repoDir, 'AGENTS.md'), 'original root instructions\n');
      execFileSync('git', ['add', 'AGENTS.md'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Add root agents'], { cwd: repoDir, stdio: 'pipe' });
      const workerName = 'worker-agents-dirty';
      const info = createWorkerWorktree(teamName, workerName, repoDir);
      const agentsPath = join(info.path, 'AGENTS.md');
      const backupPath = join(repoDir, '.omc', 'state', 'team', teamName, 'workers', workerName, 'worktree-root-agents.json');
      installWorktreeRootAgents(teamName, workerName, repoDir, info.path, 'managed overlay\n');
      writeFileSync(join(info.path, 'dirty.txt'), 'dirty');

      const result = cleanupTeamWorktrees(teamName, repoDir);

      expect(result.preserved).toHaveLength(1);
      expect(result.preserved[0]?.reason).toMatch(/worktree_dirty/);
      expect(existsSync(info.path)).toBe(true);
      expect(readFileSync(agentsPath, 'utf-8')).toBe(composeRootAgents('managed overlay\n', 'original root instructions\n'));
      expect(existsSync(backupPath)).toBe(true);
      expect(listTeamWorktrees(teamName, repoDir).map(w => w.workerName)).toContain(workerName);
    });

    it('restores managed AGENTS.md only after removal preflight confirms no other dirty edits', () => {
      writeFileSync(join(repoDir, 'AGENTS.md'), 'original root instructions\n');
      execFileSync('git', ['add', 'AGENTS.md'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Add root agents'], { cwd: repoDir, stdio: 'pipe' });
      const workerName = 'worker-agents-clean-preflight';
      const info = createWorkerWorktree(teamName, workerName, repoDir);
      const agentsPath = join(info.path, 'AGENTS.md');
      const backupPath = join(repoDir, '.omc', 'state', 'team', teamName, 'workers', workerName, 'worktree-root-agents.json');
      installWorktreeRootAgents(teamName, workerName, repoDir, info.path, 'managed overlay\n');

      expect(() => prepareWorkerWorktreeForRemoval(teamName, workerName, repoDir, info.path)).not.toThrow();

      expect(readFileSync(agentsPath, 'utf-8')).toBe('original root instructions\n');
      expect(existsSync(backupPath)).toBe(false);
    });


    it('cleans up backup metadata after a partial AGENTS.md install left original content intact', () => {
      writeFileSync(join(repoDir, 'AGENTS.md'), 'original root instructions\n');
      execFileSync('git', ['add', 'AGENTS.md'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Add root agents'], { cwd: repoDir, stdio: 'pipe' });
      const workerName = 'worker-agents-partial-install';
      const info = createWorkerWorktree(teamName, workerName, repoDir);
      const backupDir = join(repoDir, '.omc', 'state', 'team', teamName, 'workers', workerName);
      const backupPath = join(backupDir, 'worktree-root-agents.json');
      mkdirSync(backupDir, { recursive: true });
      writeFileSync(backupPath, JSON.stringify({
        worktreePath: info.path,
        hadOriginal: true,
        originalContent: 'original root instructions\n',
        installedContent: 'managed overlay\n',
        installedAt: new Date().toISOString(),
      }), 'utf-8');

      expect(readFileSync(join(info.path, 'AGENTS.md'), 'utf-8')).toBe('original root instructions\n');

      removeWorkerWorktree(teamName, workerName, repoDir);

      expect(existsSync(info.path)).toBe(false);
      expect(existsSync(backupPath)).toBe(false);
    });

    it('preserves the worktree when AGENTS.md itself was modified by the worker', () => {
      const info = createWorkerWorktree(teamName, 'worker-agents-edited', repoDir);
      const agentsPath = join(info.path, 'AGENTS.md');
      installWorktreeRootAgents(teamName, 'worker-agents-edited', repoDir, info.path, 'managed overlay\n');
      writeFileSync(agentsPath, 'worker edited instructions\n');

      expect(() => removeWorkerWorktree(teamName, 'worker-agents-edited', repoDir)).toThrow(/agents_dirty/);
      expect(existsSync(info.path)).toBe(true);
      expect(readFileSync(agentsPath, 'utf-8')).toBe('worker edited instructions\n');
    });

    it('puts the worker block before the repository AGENTS.md and restores the original byte for byte', () => {
      writeFileSync(join(repoDir, 'AGENTS.md'), 'original root instructions\n');
      execFileSync('git', ['add', 'AGENTS.md'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Add root agents'], { cwd: repoDir, stdio: 'pipe' });
      const info = createWorkerWorktree(teamName, 'worker-agents-block', repoDir);
      const agentsPath = join(info.path, 'AGENTS.md');

      installWorktreeRootAgents(teamName, 'worker-agents-block', repoDir, info.path, 'managed overlay\n');
      const installed = readFileSync(agentsPath, 'utf-8');
      expect(installed.startsWith('<!-- OMC:TEAM:WORKER:START -->\nmanaged overlay')).toBe(true);
      expect(installed.endsWith('original root instructions\n')).toBe(true);

      expect(restoreWorktreeRootAgents(teamName, 'worker-agents-block', repoDir, info.path)).toEqual({ restored: true });
      expect(readFileSync(agentsPath, 'utf-8')).toBe('original root instructions\n');
      expect(execFileSync('git', ['status', '--porcelain'], { cwd: info.path, encoding: 'utf-8', stdio: 'pipe' })).toBe('');
    });

    it('keeps one worker block and one copy of the original when the overlay is installed again', () => {
      writeFileSync(join(repoDir, 'AGENTS.md'), 'original root instructions\n');
      execFileSync('git', ['add', 'AGENTS.md'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Add root agents'], { cwd: repoDir, stdio: 'pipe' });
      const info = createWorkerWorktree(teamName, 'worker-agents-reinstall', repoDir);
      const agentsPath = join(info.path, 'AGENTS.md');

      installWorktreeRootAgents(teamName, 'worker-agents-reinstall', repoDir, info.path, 'managed overlay\n');
      installWorktreeRootAgents(teamName, 'worker-agents-reinstall', repoDir, info.path, 'managed overlay 2\n');
      const installed = readFileSync(agentsPath, 'utf-8');
      expect(installed).toBe(composeRootAgents('managed overlay 2\n', 'original root instructions\n'));
      expect(installed.split('<!-- OMC:TEAM:WORKER:START -->')).toHaveLength(2);
      expect(installed.split('original root instructions')).toHaveLength(2);

      expect(restoreWorktreeRootAgents(teamName, 'worker-agents-reinstall', repoDir, info.path)).toEqual({ restored: true });
      expect(readFileSync(agentsPath, 'utf-8')).toBe('original root instructions\n');
    });

    it('keeps one worker block and the user text around it when the repository AGENTS.md holds a block from an earlier install', () => {
      const oldBlock = '<!-- OMC:TEAM:WORKER:START -->\nold overlay\n<!-- OMC:TEAM:WORKER:END -->\n';
      writeFileSync(join(repoDir, 'AGENTS.md'), `user head\n${oldBlock}user tail\n`);
      execFileSync('git', ['add', 'AGENTS.md'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Add root agents with a worker block'], { cwd: repoDir, stdio: 'pipe' });
      const info = createWorkerWorktree(teamName, 'worker-agents-old-block', repoDir);
      const agentsPath = join(info.path, 'AGENTS.md');

      installWorktreeRootAgents(teamName, 'worker-agents-old-block', repoDir, info.path, 'managed overlay\n');
      const installed = readFileSync(agentsPath, 'utf-8');
      expect(installed).toBe(composeRootAgents('managed overlay\n', 'user head\nuser tail\n'));
      expect(installed.split('<!-- OMC:TEAM:WORKER:START -->')).toHaveLength(2);
      expect(installed).not.toContain('old overlay');

      expect(restoreWorktreeRootAgents(teamName, 'worker-agents-old-block', repoDir, info.path)).toEqual({ restored: true });
      expect(readFileSync(agentsPath, 'utf-8')).toBe(`user head\n${oldBlock}user tail\n`);
    });

    it('does not cut the user text after a worker block start marker that has no end marker', () => {
      const broken = 'user head\n<!-- OMC:TEAM:WORKER:START -->\nhalf written\nuser tail\n';
      writeFileSync(join(repoDir, 'AGENTS.md'), broken);
      execFileSync('git', ['add', 'AGENTS.md'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Add broken worker block'], { cwd: repoDir, stdio: 'pipe' });
      const info = createWorkerWorktree(teamName, 'worker-agents-broken-block', repoDir);
      const agentsPath = join(info.path, 'AGENTS.md');

      installWorktreeRootAgents(teamName, 'worker-agents-broken-block', repoDir, info.path, 'managed overlay\n');
      expect(readFileSync(agentsPath, 'utf-8')).toBe(composeRootAgents('managed overlay\n', broken));

      expect(restoreWorktreeRootAgents(teamName, 'worker-agents-broken-block', repoDir, info.path)).toEqual({ restored: true });
      expect(readFileSync(agentsPath, 'utf-8')).toBe(broken);
    });

    it('cuts only the complete worker blocks when a broken one comes before them', () => {
      const broken = '<!-- OMC:TEAM:WORKER:START -->\nhalf written\n';
      const complete = '<!-- OMC:TEAM:WORKER:START -->\nold overlay\n<!-- OMC:TEAM:WORKER:END -->\n';
      const composed = composeRootAgents('managed overlay\n', `user head\n${broken}user mid\n${complete}user tail\n`);
      expect(composed.endsWith(`user head\n${broken}user mid\nuser tail\n`)).toBe(true);
      expect(composed).not.toContain('old overlay');
    });

    // The overlay a worker gets from the real generator, so the installed block is the one a worker reads.
    function realWorkerOverlay(workerName: string, cwd: string): string {
      return generateWorkerOverlay({
        teamName,
        workerName,
        agentType: 'claude',
        tasks: [{ id: '1', subject: 'Task', description: 'Do the task' }],
        cwd,
      });
    }

    function commitRootAgentsBytes(bytes: Buffer): void {
      writeFileSync(join(repoDir, 'AGENTS.md'), bytes);
      execFileSync('git', ['add', 'AGENTS.md'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Add root agents'], { cwd: repoDir, stdio: 'pipe' });
    }

    it('restores the repository AGENTS.md byte for byte after a real worker overlay was installed over it', () => {
      const original = Buffer.from('user rules\r\n\r\nno final newline');
      commitRootAgentsBytes(original);
      const workerName = 'worker-agents-real-block';
      const info = createWorkerWorktree(teamName, workerName, repoDir);
      const agentsPath = join(info.path, 'AGENTS.md');

      installWorktreeRootAgents(teamName, workerName, repoDir, info.path, realWorkerOverlay(workerName, info.path));
      const installed = readFileSync(agentsPath, 'utf-8');
      expect(installed.startsWith('<!-- OMC:TEAM:WORKER:START -->')).toBe(true);
      expect(installed.split('<!-- OMC:TEAM:WORKER:START -->')).toHaveLength(2);
      expect(installed.endsWith(original.toString('utf-8'))).toBe(true);

      expect(restoreWorktreeRootAgents(teamName, workerName, repoDir, info.path)).toEqual({ restored: true });
      expect(readFileSync(agentsPath).equals(original)).toBe(true);
    });

    it('restores the same bytes from a backup saved without overlayContent', () => {
      const original = Buffer.from('user rules\r\n\r\nno final newline');
      commitRootAgentsBytes(original);
      const workerName = 'worker-agents-no-overlay-field';
      const info = createWorkerWorktree(teamName, workerName, repoDir);
      const agentsPath = join(info.path, 'AGENTS.md');
      installWorktreeRootAgents(teamName, workerName, repoDir, info.path, realWorkerOverlay(workerName, info.path));

      const backupPath = join(repoDir, '.omc', 'state', 'team', teamName, 'workers', workerName, 'worktree-root-agents.json');
      const backup = JSON.parse(readFileSync(backupPath, 'utf-8'));
      delete backup.overlayContent;
      writeFileSync(backupPath, JSON.stringify(backup));

      expect(restoreWorktreeRootAgents(teamName, workerName, repoDir, info.path)).toEqual({ restored: true });
      expect(readFileSync(agentsPath).equals(original)).toBe(true);
    });

    it('reinstalls a missing overlay from the saved content when the backup has no overlayContent', () => {
      // The base has no AGENTS.md, so a missing overlay is an install that stopped before it was written.
      execFileSync('git', ['rm', '-q', 'AGENTS.md'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Remove root agents'], { cwd: repoDir, stdio: 'pipe' });
      const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf-8' }).trim();
      const workerName = 'worker-agents-stopped-install';
      const info = createWorkerWorktree(teamName, workerName, repoDir);
      const agentsPath = join(info.path, 'AGENTS.md');
      installWorktreeRootAgents(teamName, workerName, repoDir, info.path, realWorkerOverlay(workerName, info.path));
      const installed = readFileSync(agentsPath, 'utf-8');
      rmSync(agentsPath);

      const backupPath = join(repoDir, '.omc', 'state', 'team', teamName, 'workers', workerName, 'worktree-root-agents.json');
      const backup = JSON.parse(readFileSync(backupPath, 'utf-8'));
      delete backup.overlayContent;
      writeFileSync(backupPath, JSON.stringify(backup));

      expect(() => advanceWorkerWorktreeToBase(teamName, workerName, repoDir, base)).not.toThrow();
      expect(readFileSync(agentsPath, 'utf-8')).toBe(installed);
    });

    it('keeps one worker block when the base changes AGENTS.md and the backup has no overlayContent', () => {
      commitRootAgentsBytes(Buffer.from('user rules\n'));
      const workerName = 'worker-agents-base-changes-old-backup';
      const info = createWorkerWorktree(teamName, workerName, repoDir);
      const agentsPath = join(info.path, 'AGENTS.md');
      const overlay = realWorkerOverlay(workerName, info.path);
      installWorktreeRootAgents(teamName, workerName, repoDir, info.path, overlay);

      const backupPath = join(repoDir, '.omc', 'state', 'team', teamName, 'workers', workerName, 'worktree-root-agents.json');
      const backup = JSON.parse(readFileSync(backupPath, 'utf-8'));
      delete backup.overlayContent;
      writeFileSync(backupPath, JSON.stringify(backup));

      commitRootAgentsBytes(Buffer.from('changed rules\n'));
      const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf-8' }).trim();
      expect(() => advanceWorkerWorktreeToBase(teamName, workerName, repoDir, base)).not.toThrow();
      expect(readFileSync(agentsPath, 'utf-8')).toBe(composeRootAgents(overlay, 'changed rules\n'));
    });

    it('reports agents_dirty, not a path traversal, when a first install finds AGENTS.md linked to a file outside the worktree', () => {
      const workerName = 'worker-agents-outside-first';
      const info = createWorkerWorktree(teamName, workerName, repoDir);
      const agentsPath = join(info.path, 'AGENTS.md');
      const outsideDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'git-worktree-outside-')));
      try {
        const outsideFile = join(outsideDir, 'NOTES.md');
        writeFileSync(outsideFile, 'OUTSIDE\n', 'utf-8');
        rmSync(agentsPath);
        symlinkSync(outsideFile, agentsPath);

        expect(() => installWorktreeRootAgents(teamName, workerName, repoDir, info.path, 'managed overlay\n')).toThrow(/agents_dirty/);
        expect(readlinkSync(agentsPath)).toBe(outsideFile);
        expect(readFileSync(outsideFile, 'utf-8')).toBe('OUTSIDE\n');
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }
    });

    it('reports agents_dirty, not a path traversal, when a reinstall finds AGENTS.md linked to a file outside the worktree', () => {
      const workerName = 'worker-agents-outside-reinstall';
      const info = createWorkerWorktree(teamName, workerName, repoDir);
      const agentsPath = join(info.path, 'AGENTS.md');
      installWorktreeRootAgents(teamName, workerName, repoDir, info.path, 'managed overlay\n');
      const outsideDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'git-worktree-outside-')));
      try {
        const outsideFile = join(outsideDir, 'NOTES.md');
        writeFileSync(outsideFile, 'OUTSIDE\n', 'utf-8');
        rmSync(agentsPath);
        symlinkSync(outsideFile, agentsPath);

        expect(() => installWorktreeRootAgents(teamName, workerName, repoDir, info.path, 'managed overlay 2\n')).toThrow(/agents_dirty/);
        expect(readlinkSync(agentsPath)).toBe(outsideFile);
        expect(readFileSync(outsideFile, 'utf-8')).toBe('OUTSIDE\n');
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }
    });

    it('keeps the whole worker block within the first 32 KiB of a 40 KiB original', () => {
      const original = 'rule\n'.repeat(8192);
      expect(Buffer.byteLength(original)).toBe(40 * 1024);
      writeFileSync(join(repoDir, 'AGENTS.md'), original);
      execFileSync('git', ['add', 'AGENTS.md'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Add large root agents'], { cwd: repoDir, stdio: 'pipe' });
      const info = createWorkerWorktree(teamName, 'worker-agents-large', repoDir);
      const agentsPath = join(info.path, 'AGENTS.md');

      installWorktreeRootAgents(teamName, 'worker-agents-large', repoDir, info.path, 'managed overlay\n');
      const installed = readFileSync(agentsPath);
      const endMarker = Buffer.from('<!-- OMC:TEAM:WORKER:END -->');
      const endAt = installed.indexOf(endMarker);
      expect(endAt).toBeGreaterThanOrEqual(0);
      expect(endAt + endMarker.length).toBeLessThanOrEqual(32 * 1024);
      expect(installed.toString('utf-8').endsWith(original)).toBe(true);
    });

    // An earlier team's worktree folder goes away while its root AGENTS.md copy stays saved in the leader's state.
    function leaveCopyOfEarlierWorktree(workerName: string, overlay: string): void {
      const earlier = createWorkerWorktree(teamName, workerName, repoDir);
      installWorktreeRootAgents(teamName, workerName, repoDir, earlier.path, overlay);
      rmSync(earlier.path, { recursive: true, force: true });
      execFileSync('git', ['worktree', 'prune'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['branch', '-D', earlier.branch], { cwd: repoDir, stdio: 'pipe' });
    }

    function commitOriginalRootAgents(): void {
      writeFileSync(join(repoDir, 'AGENTS.md'), 'original root instructions\n');
      execFileSync('git', ['add', 'AGENTS.md'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Add root agents'], { cwd: repoDir, stdio: 'pipe' });
    }

    it('installs the overlay in a fresh worktree past an earlier copy that has no unsaved work, and keeps that copy', () => {
      commitOriginalRootAgents();
      const workerName = 'worker-agents-earlier-copy';
      leaveCopyOfEarlierWorktree(workerName, 'earlier overlay\n');
      const fresh = createWorkerWorktree(teamName, workerName, repoDir);
      const backupDir = join(repoDir, '.omc', 'state', 'team', teamName, 'workers', workerName);

      expect(() => installWorktreeRootAgents(teamName, workerName, repoDir, fresh.path, 'managed overlay\n')).not.toThrow();

      expect(readFileSync(join(fresh.path, 'AGENTS.md'), 'utf-8')).toBe(composeRootAgents('managed overlay\n', 'original root instructions\n'));
      const keptCopies = readdirSync(backupDir).filter(name => name.startsWith('worktree-root-agents.json.orphan-'));
      expect(keptCopies.map(name => JSON.parse(readFileSync(join(backupDir, name), 'utf-8')).installedContent)).toEqual([
        composeRootAgents('earlier overlay\n', 'original root instructions\n'),
      ]);

      expect(restoreWorktreeRootAgents(teamName, workerName, repoDir, fresh.path)).toEqual({ restored: true });
      expect(readFileSync(join(fresh.path, 'AGENTS.md'), 'utf-8')).toBe('original root instructions\n');
    });

    it('blocks the overlay in a fresh worktree whose root AGENTS.md holds unsaved edits, and keeps the earlier copy as it was', () => {
      commitOriginalRootAgents();
      const workerName = 'worker-agents-earlier-edits';
      leaveCopyOfEarlierWorktree(workerName, 'earlier overlay\n');
      const fresh = createWorkerWorktree(teamName, workerName, repoDir);
      const agentsPath = join(fresh.path, 'AGENTS.md');
      writeFileSync(agentsPath, 'unsaved user edits\n');
      const backupDir = join(repoDir, '.omc', 'state', 'team', teamName, 'workers', workerName);
      const backupPath = join(backupDir, 'worktree-root-agents.json');
      const copyBefore = readFileSync(backupPath, 'utf-8');

      expect(() => installWorktreeRootAgents(teamName, workerName, repoDir, fresh.path, 'managed overlay\n')).toThrow(/agents_dirty/);

      expect(readFileSync(agentsPath, 'utf-8')).toBe('unsaved user edits\n');
      expect(readFileSync(backupPath, 'utf-8')).toBe(copyBefore);
      expect(readdirSync(backupDir).filter(name => name.startsWith('worktree-root-agents.json.orphan-'))).toEqual([]);
    });
  });

  describe('workerWorktreeChanged', () => {
    it('ignores generated session state under .omc/state/sessions', () => {
      const info = createWorkerWorktree(teamName, 'worker-readonly', repoDir);
      expect(workerWorktreeChanged(repoDir, teamName, 'worker-readonly', info.path)).toBe(false);
      const sessionFile = join(info.path, '.omc', 'state', 'sessions', 'sess-1', 'read-dedup-main.json');
      mkdirSync(dirname(sessionFile), { recursive: true });
      writeFileSync(sessionFile, '{}');
      expect(workerWorktreeChanged(repoDir, teamName, 'worker-readonly', info.path)).toBe(false);
      writeFileSync(join(info.path, 'source.ts'), 'changed\n');
      expect(workerWorktreeChanged(repoDir, teamName, 'worker-readonly', info.path)).toBe(true);
    });

    it('uses an explicit per-task baseline commit instead of the worktree creation commit', () => {
      const info = createWorkerWorktree(teamName, 'worker-task-baseline', repoDir);
      writeFileSync(join(info.path, 'source.ts'), 'changed\n');
      execFileSync('git', ['add', 'source.ts'], { cwd: info.path, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'task A'], { cwd: info.path, stdio: 'pipe' });
      const taskBase = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: info.path, encoding: 'utf-8' }).trim();
      expect(workerWorktreeChanged(repoDir, teamName, 'worker-task-baseline', info.path)).toBe(true);
      expect(workerWorktreeChanged(repoDir, teamName, 'worker-task-baseline', info.path, taskBase)).toBe(false);
      writeFileSync(join(info.path, 'next.ts'), 'task B\n');
      expect(workerWorktreeChanged(repoDir, teamName, 'worker-task-baseline', info.path, taskBase)).toBe(true);
    });
  });

  describe('workerWorktreeChangesOutside', () => {
    it('reads the status without writing the index', () => {
      const info = createWorkerWorktree(teamName, 'worker-status', repoDir);
      const indexPath = resolve(info.path, execFileSync('git', ['rev-parse', '--git-path', 'index'], { cwd: info.path, encoding: 'utf-8' }).trim());
      // A stat that differs from the index makes a plain status refresh the index and write it back.
      const later = new Date(Date.now() + 3_600_000);
      utimesSync(join(info.path, 'README.md'), later, later);
      const before = readFileSync(indexPath);
      const check = workerWorktreeChangesOutside(info.path, () => false);
      // A failed git call writes nothing either, so the check must have run.
      expect(check.error).toBeUndefined();
      expect(readFileSync(indexPath).equals(before)).toBe(true);
    });
  });

  describe('listTeamWorktrees', () => {
    it('returns empty for team with no worktrees', () => {
      const list = listTeamWorktrees(teamName, repoDir);
      expect(list).toEqual([]);
    });

    it('lists created worktrees', () => {
      createWorkerWorktree(teamName, 'worker1', repoDir);
      createWorkerWorktree(teamName, 'worker2', repoDir);

      const list = listTeamWorktrees(teamName, repoDir);
      expect(list).toHaveLength(2);
      expect(list.map(w => w.workerName)).toContain('worker1');
      expect(list.map(w => w.workerName)).toContain('worker2');
    });
  });

  describe('cleanupTeamWorktrees', () => {
    function commitInWorktree(path: string): string {
      writeFileSync(join(path, 'work.txt'), 'worker output\n');
      execFileSync('git', ['add', 'work.txt'], { cwd: path, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Worker commit'], { cwd: path, stdio: 'pipe' });
      return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: path, encoding: 'utf-8' }).trim();
    }

    function refsContaining(sha: string): string {
      return execFileSync('git', ['for-each-ref', '--contains', sha], { cwd: repoDir, encoding: 'utf-8' }).trim();
    }

    it.each(['named', 'detached'] as const)('preserves a clean %s worktree whose commit is on no other ref', (mode) => {
      const info = ensureWorkerWorktree(teamName, 'worker1', repoDir, { mode });
      const sha = commitInWorktree(info!.path);

      const result = cleanupTeamWorktrees(teamName, repoDir);

      expect(result.removed).toEqual([]);
      const reason = result.preserved[0]?.reason ?? '';
      expect(reason).toMatch(/worktree_unmerged/);
      // A detached worktree has no branch to merge: its HEAD commit is named instead, and no worker branch is.
      expect(reason).toContain(mode === 'named' ? 'git merge omc-team/test-wt/worker1' : `git merge ${sha}`);
      if (mode === 'detached') expect(reason).not.toContain('omc-team/test-wt/worker1');
      expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: info!.path, encoding: 'utf-8' }).trim()).toBe(sha);
    });

    it.each(['named', 'detached'] as const)('names the merge command of a clean %s workspace copy the same way as a worktree', (mode) => {
      ensureWorkerWorkspaceCopies(teamName, 'worker1', repoDir, [{ name: 'app', repoRoot: repoDir }], { mode });
      const sha = commitInWorktree(join(getWorktreePath(repoDir, teamName, 'worker1'), 'app'));

      const result = cleanupTeamWorktrees(teamName, repoDir);

      expect(result.removed).toEqual([]);
      const reason = result.preserved[0]?.reason ?? '';
      expect(reason).toMatch(/worktree_unmerged/);
      expect(reason).toContain(mode === 'named' ? 'git merge omc-team/test-wt/worker1' : `git merge ${sha}`);
      if (mode === 'detached') expect(reason).not.toContain('omc-team/test-wt/worker1');
    });

    it('keeps the branch when the worker moved its worktree off the unmerged commit', () => {
      const info = createWorkerWorktree(teamName, 'worker1', repoDir);
      const sha = commitInWorktree(info.path);
      execFileSync('git', ['switch', '--detach', 'HEAD~1'], { cwd: info.path, stdio: 'pipe' });

      const result = cleanupTeamWorktrees(teamName, repoDir);

      expect(result.preserved[0]?.reason).toMatch(/worktree_unmerged/);
      expect(refsContaining(sha)).not.toBe('');
    });

    it('keeps the branch when the worktree directory is already gone', () => {
      const info = createWorkerWorktree(teamName, 'worker1', repoDir);
      const sha = commitInWorktree(info.path);
      rmSync(info.path, { recursive: true, force: true });

      const result = cleanupTeamWorktrees(teamName, repoDir);

      expect(result.preserved[0]?.reason).toMatch(/worktree_unmerged/);
      expect(refsContaining(sha)).not.toBe('');
    });

    it('does not count a stash as keeping the commit safe', () => {
      const info = createWorkerWorktree(teamName, 'worker1', repoDir);
      const sha = commitInWorktree(info.path);
      writeFileSync(join(info.path, 'work.txt'), 'uncommitted\n');
      execFileSync('git', ['stash'], { cwd: info.path, stdio: 'pipe' });

      const result = cleanupTeamWorktrees(teamName, repoDir);

      expect(result.preserved[0]?.reason).toMatch(/worktree_unmerged/);
      expect(execFileSync('git', ['for-each-ref', '--contains', sha, 'refs/heads'], { cwd: repoDir, encoding: 'utf-8' }).trim()).not.toBe('');
    });

    it('removes the worktree on retry once its commit is merged into the leader branch', () => {
      const info = createWorkerWorktree(teamName, 'worker1', repoDir);
      const sha = commitInWorktree(info.path);
      expect(cleanupTeamWorktrees(teamName, repoDir).removed).toEqual([]);

      execFileSync('git', ['merge', '--no-ff', '-m', 'Merge worker', info.branch], { cwd: repoDir, stdio: 'pipe' });
      const result = cleanupTeamWorktrees(teamName, repoDir);

      expect(result.removed).toEqual(['worker1']);
      expect(existsSync(info.path)).toBe(false);
      expect(refsContaining(sha)).not.toBe('');
    });

    it('does not count a sibling worker branch as keeping a shared commit safe', () => {
      const first = createWorkerWorktree(teamName, 'worker1', repoDir);
      const sha = commitInWorktree(first.path);
      createWorkerWorktree(teamName, 'worker2', repoDir, sha);

      const result = cleanupTeamWorktrees(teamName, repoDir);

      expect(result.preserved.map((entry) => entry.workerName)).toEqual(['worker1']);
      expect(existsSync(first.path)).toBe(true);
      expect(refsContaining(sha)).not.toBe('');
    });

    it('does not count another team\'s worker branch as keeping a commit safe', () => {
      const info = createWorkerWorktree(teamName, 'worker1', repoDir);
      const sha = commitInWorktree(info.path);
      createWorkerWorktree('other-team', 'worker1', repoDir, sha);

      expect(cleanupTeamWorktrees(teamName, repoDir).preserved[0]?.reason).toMatch(/worktree_unmerged/);
      cleanupTeamWorktrees('other-team', repoDir);
      expect(refsContaining(sha)).not.toBe('');
    });

    it('removes a worker with no commits after a leader amend drops its base from every branch', () => {
      const info = createWorkerWorktree(teamName, 'worker1', repoDir);
      execFileSync('git', ['commit', '--amend', '-m', 'Amended'], { cwd: repoDir, stdio: 'pipe' });

      expect(cleanupTeamWorktrees(teamName, repoDir).removed).toEqual(['worker1']);
      expect(existsSync(info.path)).toBe(false);
    });

    it('keeps worker commits protected when the worktree is reused', () => {
      const info = createWorkerWorktree(teamName, 'worker1', repoDir);
      const sha = commitInWorktree(info.path);
      createWorkerWorktree(teamName, 'worker1', repoDir);

      expect(cleanupTeamWorktrees(teamName, repoDir).preserved[0]?.reason).toMatch(/worktree_unmerged/);
      expect(refsContaining(sha)).not.toBe('');
    });

    it('still removes a worker reset to the leader after git prunes its recorded base', () => {
      const info = createWorkerWorktree(teamName, 'worker1', repoDir);
      const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf-8' }).trim();
      execFileSync('git', ['commit', '--amend', '-m', 'Amended'], { cwd: repoDir, stdio: 'pipe' });
      const amended = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf-8' }).trim();
      execFileSync('git', ['reset', '--hard', amended], { cwd: info.path, stdio: 'pipe' });
      execFileSync('git', ['reflog', 'expire', '--expire=now', '--all'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['gc', '--prune=now'], { cwd: repoDir, stdio: 'pipe' });
      expect(() => execFileSync('git', ['cat-file', '-e', base], { cwd: repoDir, stdio: 'pipe' })).toThrow();

      expect(cleanupTeamWorktrees(teamName, repoDir).removed).toEqual(['worker1']);
      expect(existsSync(info.path)).toBe(false);
    });

    it('still keeps worker commits made on top of a base that left every branch', () => {
      const info = createWorkerWorktree(teamName, 'worker1', repoDir);
      execFileSync('git', ['commit', '--amend', '-m', 'Amended'], { cwd: repoDir, stdio: 'pipe' });
      const sha = commitInWorktree(info.path);

      expect(cleanupTeamWorktrees(teamName, repoDir).preserved[0]?.reason).toMatch(/worktree_unmerged/);
      expect(refsContaining(sha)).not.toBe('');
    });

    it('lets a kept worktree be prepared for scale-down without touching its commits', () => {
      const info = createWorkerWorktree(teamName, 'worker1', repoDir);
      const sha = commitInWorktree(info.path);

      expect(() => prepareWorkerWorktreeForRemoval(teamName, 'worker1', repoDir)).not.toThrow();
      expect(refsContaining(sha)).not.toBe('');
    });

    it('removes all worktrees for a team', () => {
      createWorkerWorktree(teamName, 'worker1', repoDir);
      createWorkerWorktree(teamName, 'worker2', repoDir);

      expect(listTeamWorktrees(teamName, repoDir)).toHaveLength(2);

      const result = cleanupTeamWorktrees(teamName, repoDir);

      expect(result.preserved).toHaveLength(0);
      expect(listTeamWorktrees(teamName, repoDir)).toHaveLength(0);
    });

    it('preserves dirty worktrees during cleanup and leaves metadata for follow-up', () => {
      const dirty = createWorkerWorktree(teamName, 'worker-dirty', repoDir);
      writeFileSync(join(dirty.path, 'dirty.txt'), 'dirty');

      const result = cleanupTeamWorktrees(teamName, repoDir);

      expect(result.removed).toHaveLength(0);
      expect(result.preserved).toHaveLength(1);
      expect(existsSync(dirty.path)).toBe(true);
      expect(listTeamWorktrees(teamName, repoDir)).toHaveLength(1);
    });

    it('restores a pre-existing worktree-root AGENTS.md before removing a clean worktree', () => {
      const info = createWorkerWorktree(teamName, 'worker-agents', repoDir);
      const agentsPath = join(info.path, 'AGENTS.md');

      installWorktreeRootAgents(teamName, 'worker-agents', repoDir, info.path, 'managed worker overlay');
      expect(readFileSync(agentsPath, 'utf-8')).toBe(composeRootAgents('managed worker overlay', 'original instructions'));

      restoreWorktreeRootAgents(teamName, 'worker-agents', repoDir, info.path);
      expect(readFileSync(agentsPath, 'utf-8')).toBe('original instructions');

      removeWorkerWorktree(teamName, 'worker-agents', repoDir);
      expect(existsSync(info.path)).toBe(false);
    });

    it('preserves a worktree when the managed root AGENTS.md was edited', () => {
      const info = createWorkerWorktree(teamName, 'worker-agents-dirty', repoDir);
      installWorktreeRootAgents(teamName, 'worker-agents-dirty', repoDir, info.path, 'managed worker overlay');
      writeFileSync(join(info.path, 'AGENTS.md'), 'human edits');

      const result = cleanupTeamWorktrees(teamName, repoDir);

      expect(result.removed).toHaveLength(0);
      expect(result.preserved).toHaveLength(1);
      expect(result.preserved[0]?.reason).toContain('agents_dirty');
      expect(existsSync(info.path)).toBe(true);
      expect(readFileSync(join(info.path, 'AGENTS.md'), 'utf-8')).toBe('human edits');
    });






    it('preserves corrupt root AGENTS backup for metadata-listed workers', () => {
      const info = createWorkerWorktree(teamName, 'worker-corrupt-backup', repoDir);
      const backupDir = join(repoDir, '.omc', 'state', 'team', teamName, 'workers', 'worker-corrupt-backup');
      const backupPath = join(backupDir, 'worktree-root-agents.json');
      mkdirSync(backupDir, { recursive: true });
      writeFileSync(backupPath, '{not-json', 'utf-8');
      rmSync(info.path, { recursive: true, force: true });

      const result = cleanupTeamWorktrees(teamName, repoDir);

      expect(result.removed).toHaveLength(0);
      expect(result.preserved).toHaveLength(1);
      expect(result.preserved[0]?.path).toBe(backupPath);
      expect(result.preserved[0]?.reason).toContain('worktree_root_agents_backup_unreadable');
      expect(existsSync(backupPath)).toBe(true);
    });

    it('preserves team state cleanup when only worktree-root AGENTS backup remains', () => {
      const backupPath = join(repoDir, '.omc', 'state', 'team', teamName, 'workers', 'worker-backup', 'worktree-root-agents.json');
      mkdirSync(join(repoDir, '.omc', 'state', 'team', teamName, 'workers', 'worker-backup'), { recursive: true });
      writeFileSync(backupPath, JSON.stringify({
        worktreePath: join(repoDir, '.omc', 'team', teamName, 'worktrees', 'worker-backup'),
        hadOriginal: true,
        originalContent: 'original',
        installedContent: 'managed',
        installedAt: new Date().toISOString(),
      }), 'utf-8');

      const result = cleanupTeamWorktrees(teamName, repoDir);

      expect(result.removed).toHaveLength(0);
      expect(result.preserved).toHaveLength(1);
      expect(result.preserved[0]?.path).toBe(backupPath);
      expect(result.preserved[0]?.reason).toContain('orphaned_worktree_root_agents_backup');
      expect(existsSync(backupPath)).toBe(true);
    });

    it('preserves team state cleanup when worktree metadata is corrupt', () => {
      const metadataPath = join(repoDir, '.omc', 'state', 'team', teamName, 'worktrees.json');
      mkdirSync(join(repoDir, '.omc', 'state', 'team', teamName), { recursive: true });
      writeFileSync(metadataPath, '{not-json', 'utf-8');

      const result = cleanupTeamWorktrees(teamName, repoDir);

      expect(result.removed).toHaveLength(0);
      expect(result.preserved).toHaveLength(1);
      expect(result.preserved[0]?.path).toBe(metadataPath);
      expect(result.preserved[0]?.reason).toContain('worktree_metadata_unreadable');
      expect(existsSync(metadataPath)).toBe(true);
    });
  });

  describe('legacy worktree metadata file', () => {
    const canonicalMetadataPath = () => join(repoDir, '.omc', 'state', 'team', teamName, 'worktrees.json');
    const legacyMetadataPath = () => join(repoDir, '.omc', 'state', 'team-bridge', teamName, 'worktrees.json');
    const workerEntry = (workerName: string, path: string, baseCommit: string) => ({
      path,
      branch: `omc-team/${teamName}/${workerName}`,
      workerName,
      teamName,
      createdAt: '2026-12-20T00:00:00.000Z',
      baseCommit,
    });
    const writeMetadataFile = (filePath: string, entries: unknown[]) => {
      mkdirSync(join(filePath, '..'), { recursive: true });
      writeFileSync(filePath, JSON.stringify(entries), 'utf-8');
    };

    it('prefers the canonical entry over the legacy entry for the same worker', () => {
      writeMetadataFile(canonicalMetadataPath(), [workerEntry('worker1', '/canonical/worker1', 'canonical-base')]);
      writeMetadataFile(legacyMetadataPath(), [workerEntry('worker1', '/legacy/worker1', 'legacy-base')]);

      const worker = listTeamWorktrees(teamName, repoDir).find(w => w.workerName === 'worker1');
      expect(worker?.path).toBe('/canonical/worker1');
      expect(worker?.baseCommit).toBe('canonical-base');
    });

    it('does not bring a removed worker back from the legacy file', () => {
      writeMetadataFile(canonicalMetadataPath(), [workerEntry('worker1', '/canonical/worker1', 'canonical-base')]);
      writeMetadataFile(legacyMetadataPath(), [workerEntry('worker1', '/legacy/worker1', 'legacy-base')]);

      removeWorkerWorktree(teamName, 'worker1', repoDir);

      expect(listTeamWorktrees(teamName, repoDir).map(w => w.workerName)).not.toContain('worker1');
    });

    it('drops only the removed worker from the legacy file on disk and keeps the other workers', () => {
      writeMetadataFile(legacyMetadataPath(), [
        workerEntry('worker1', '/legacy/worker1', 'legacy-base'),
        workerEntry('worker2', '/legacy/worker2', 'legacy-base'),
      ]);

      removeWorkerWorktree(teamName, 'worker1', repoDir);

      const legacy = JSON.parse(readFileSync(legacyMetadataPath(), 'utf-8')) as Array<{ workerName: string }>;
      expect(legacy.map(entry => entry.workerName)).toEqual(['worker2']);
      expect(listTeamWorktrees(teamName, repoDir).map(w => w.workerName)).toEqual(['worker2']);
    });

    it('leaves a legacy file it cannot parse byte-identical when a worker is removed', () => {
      mkdirSync(join(legacyMetadataPath(), '..'), { recursive: true });
      writeFileSync(legacyMetadataPath(), '{not-json', 'utf-8');

      removeWorkerWorktree(teamName, 'worker1', repoDir);

      expect(readFileSync(legacyMetadataPath(), 'utf-8')).toBe('{not-json');
    });

    it('does not rewrite a legacy file that has no entry for the removed worker', () => {
      writeMetadataFile(legacyMetadataPath(), [workerEntry('worker2', '/legacy/worker2', 'legacy-base')]);
      const original = readFileSync(legacyMetadataPath(), 'utf-8');

      removeWorkerWorktree(teamName, 'worker1', repoDir);

      expect(readFileSync(legacyMetadataPath(), 'utf-8')).toBe(original);
    });

    it('refuses to rewrite a legacy file that is a symlink out of the state directory', () => {
      const outsideDir = mkdtempSync(join(tmpdir(), 'git-worktree-outside-'));
      try {
        const outsideFile = join(outsideDir, 'worktrees.json');
        const outsideContent = JSON.stringify([workerEntry('worker1', '/outside/worker1', 'outside-base')]);
        writeFileSync(outsideFile, outsideContent, 'utf-8');
        mkdirSync(join(legacyMetadataPath(), '..'), { recursive: true });
        symlinkSync(outsideFile, legacyMetadataPath());

        expect(() => removeWorkerWorktree(teamName, 'worker1', repoDir)).toThrow(/Path traversal/);
        expect(readFileSync(outsideFile, 'utf-8')).toBe(outsideContent);
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }
    });

    it('lets the canonical entry win only for the worker present in both files', () => {
      writeMetadataFile(canonicalMetadataPath(), [workerEntry('worker1', '/canonical/worker1', 'canonical-base')]);
      writeMetadataFile(legacyMetadataPath(), [
        workerEntry('worker1', '/legacy/worker1', 'legacy-base'),
        workerEntry('worker2', '/legacy/worker2', 'legacy-base'),
      ]);

      const byName = new Map(listTeamWorktrees(teamName, repoDir).map(w => [w.workerName, w] as const));
      expect(byName.get('worker1')?.path).toBe('/canonical/worker1');
      expect(byName.get('worker2')?.path).toBe('/legacy/worker2');
    });
  });

  describe('linkNodeModules option', () => {
    const leaderPadPath = () => join(repoDir, 'node_modules', 'left-pad', 'index.js');
    const leaderPadSource = "module.exports = 'left-pad';\n";

    beforeEach(() => {
      writeFileSync(join(repoDir, '.gitignore'), 'node_modules/\n');
      writeFileSync(join(repoDir, 'package.json'), '{"name":"app"}\n');
      execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Add package files'], { cwd: repoDir, stdio: 'pipe' });
      mkdirSync(join(repoDir, 'node_modules', 'left-pad'), { recursive: true });
      writeFileSync(leaderPadPath(), leaderPadSource);
    });

    it('links the leader packages into a new worktree and keeps them when the worktree is removed', () => {
      const info = ensureWorkerWorktree(teamName, 'worker-linked', repoDir, { mode: 'named', linkNodeModules: true });
      const wtPath = info!.path;
      expect(info?.packagesNotLinked).toBeUndefined();
      expect(lstatSync(join(wtPath, 'node_modules', 'left-pad')).isSymbolicLink()).toBe(true);

      expect(() => removeWorkerWorktree(teamName, 'worker-linked', repoDir)).not.toThrow();

      expect(existsSync(wtPath)).toBe(false);
      expect(readFileSync(leaderPadPath(), 'utf-8')).toBe(leaderPadSource);
    });

    it('creates a plain worktree without the packages when linkNodeModules is not set', () => {
      const info = ensureWorkerWorktree(teamName, 'worker-plain', repoDir, { mode: 'named' });

      expect(existsSync(join(info!.path, 'node_modules'))).toBe(false);
      expect(info?.packagesNotLinked).toBeUndefined();
    });

    it('keeps the leader packages when the worker installed its own or replaced a link', () => {
      const info = ensureWorkerWorktree(teamName, 'worker-replaced', repoDir, { mode: 'named', linkNodeModules: true });
      const wtPath = info!.path;
      const outside = mkdtempSync(join(tmpdir(), 'git-worktree-replaced-'));
      try {
        writeFileSync(join(outside, 'keep.txt'), 'keep\n');
        unlinkSync(join(wtPath, 'node_modules', 'left-pad'));
        symlinkSync(outside, join(wtPath, 'node_modules', 'left-pad'), 'dir');
        mkdirSync(join(wtPath, 'node_modules', 'own'));
        writeFileSync(join(wtPath, 'node_modules', 'own', 'index.js'), 'own\n');

        expect(() => removeWorkerWorktree(teamName, 'worker-replaced', repoDir)).not.toThrow();

        expect(existsSync(wtPath)).toBe(false);
        expect(readFileSync(join(outside, 'keep.txt'), 'utf-8')).toBe('keep\n');
        expect(readFileSync(leaderPadPath(), 'utf-8')).toBe(leaderPadSource);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });

    /** Commits a node_modules/.bin link into the leader, so every copy made from HEAD tracks it. */
    const trackBinLinkIntoLeader = (name: string): void => {
      mkdirSync(join(repoDir, 'node_modules', '.bin'), { recursive: true });
      symlinkSync(join(repoDir, 'node_modules', 'left-pad', 'index.js'), join(repoDir, 'node_modules', '.bin', name));
      execFileSync('git', ['add', '-f', `node_modules/.bin/${name}`], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', `Track bin link ${name}`], { cwd: repoDir, stdio: 'pipe' });
    };

    itPosix('removes a copy that tracks a node_modules/.bin link into the leader when the option is off', () => {
      trackBinLinkIntoLeader('x');
      const info = ensureWorkerWorktree(teamName, 'worker-tracked', repoDir, { mode: 'named' });
      expect(lstatSync(join(info!.path, 'node_modules', '.bin', 'x')).isSymbolicLink()).toBe(true);

      expect(() => removeWorkerWorktree(teamName, 'worker-tracked', repoDir)).not.toThrow();

      expect(existsSync(info!.path)).toBe(false);
      expect(readFileSync(leaderPadPath(), 'utf-8')).toBe(leaderPadSource);
    });

    itPosix('refuses on Windows to remove a copy while a tracked link into the leader remains', () => {
      trackBinLinkIntoLeader('x');
      const info = ensureWorkerWorktree(teamName, 'worker-win', repoDir, { mode: 'named' });
      const platform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        expect(() => removeWorkerWorktree(teamName, 'worker-win', repoDir)).toThrow(
          /worktree_package_links_remain: .*links into the leader's node_modules, or directories that could not be read, remain .*rmdir <path>, never recursively/,
        );
      } finally {
        Object.defineProperty(process, 'platform', platform!);
      }

      expect(existsSync(info!.path)).toBe(true);
      expect(readFileSync(leaderPadPath(), 'utf-8')).toBe(leaderPadSource);
    });

    it('removes a dirty linked copy with OMC_PRESERVE_DIRTY, keeps its changes in the snapshot and the leader packages', () => {
      const info = ensureWorkerWorktree(teamName, 'worker-dirty-linked', repoDir, { mode: 'named', linkNodeModules: true });
      writeFileSync(join(info!.path, 'dirty.txt'), 'kept\n');
      process.env.OMC_PRESERVE_DIRTY = '1';
      try {
        expect(() => removeWorkerWorktree(teamName, 'worker-dirty-linked', repoDir)).not.toThrow();
      } finally {
        delete process.env.OMC_PRESERVE_DIRTY;
      }

      expect(existsSync(info!.path)).toBe(false);
      const [snapshot] = readdirSync(join(repoDir, '.git', 'omc-preserve'));
      const snapshotDir = join(repoDir, '.git', 'omc-preserve', snapshot!);
      expect(readFileSync(join(snapshotDir, 'untracked', 'dirty.txt'), 'utf-8')).toBe('kept\n');
      expect(existsSync(join(snapshotDir, 'untracked', 'node_modules', 'left-pad'))).toBe(false);
      expect(readFileSync(leaderPadPath(), 'utf-8')).toBe(leaderPadSource);
    });

    it('says the package links were removed when the removal is rejected after the unlink', () => {
      const info = ensureWorkerWorktree(teamName, 'worker-rejected', repoDir, { mode: 'named', linkNodeModules: true });
      writeFileSync(join(info!.path, 'dirty.txt'), 'kept\n');
      process.env.OMC_PRESERVE_DIRTY = 'require';
      process.env.OMC_PRESERVE_MAX_BYTES = '1';
      try {
        expect(() => removeWorkerWorktree(teamName, 'worker-rejected', repoDir)).toThrow(
          /worktree_preserve_incomplete.*the links to the leader's packages were removed first/,
        );
      } finally {
        delete process.env.OMC_PRESERVE_DIRTY;
        delete process.env.OMC_PRESERVE_MAX_BYTES;
      }

      expect(existsSync(join(info!.path, 'node_modules', 'left-pad'))).toBe(false);
      expect(readFileSync(leaderPadPath(), 'utf-8')).toBe(leaderPadSource);
    });
  });

  describe('OMC_PRESERVE_DIRTY on worker worktree removal', () => {
    afterEach(() => {
      delete process.env.OMC_PRESERVE_DIRTY;
    });

    // The worker directory is not a worktree any more: its copy goes to plain/ in the repository's git directory.
    function expectPlainCopy(workerPath: string): void {
      expect(existsSync(workerPath)).toBe(false);
      const snapshots = readdirSync(join(repoDir, '.git', 'omc-preserve'));
      expect(snapshots).toHaveLength(1);
      expect(readFileSync(join(repoDir, '.git', 'omc-preserve', snapshots[0]!, 'plain', 'dirty.txt'), 'utf-8')).toBe('kept\n');
    }

    it('copies a registered worker tree that was replaced by a plain directory, then removes it', () => {
      const info = createWorkerWorktree(teamName, 'worker-plain', repoDir);
      rmSync(info.path, { recursive: true, force: true });
      mkdirSync(info.path, { recursive: true });
      writeFileSync(join(info.path, 'dirty.txt'), 'kept\n');
      process.env.OMC_PRESERVE_DIRTY = '1';

      removeWorkerWorktree(teamName, 'worker-plain', repoDir);

      expectPlainCopy(info.path);
    });

    it('keeps the worker directory when require is set and its snapshot is incomplete', () => {
      const info = createWorkerWorktree(teamName, 'worker-require', repoDir);
      rmSync(info.path, { recursive: true, force: true });
      mkdirSync(info.path, { recursive: true });
      writeFileSync(join(info.path, 'dirty.txt'), 'kept\n');
      process.env.OMC_PRESERVE_DIRTY = 'require';
      process.env.OMC_PRESERVE_MAX_BYTES = '1';

      try {
        expect(() => removeWorkerWorktree(teamName, 'worker-require', repoDir)).toThrow('worktree_preserve_incomplete');
        expect(readFileSync(join(info.path, 'dirty.txt'), 'utf-8')).toBe('kept\n');
      } finally {
        delete process.env.OMC_PRESERVE_MAX_BYTES;
      }
    });

    it('copies an orphaned directory with a dangling .git file after git worktree prune', () => {
      const info = createWorkerWorktree(teamName, 'worker-orphan', repoDir);
      rmSync(info.path, { recursive: true, force: true });
      execFileSync('git', ['worktree', 'prune'], { cwd: repoDir, stdio: 'pipe' });
      mkdirSync(info.path, { recursive: true });
      writeFileSync(join(info.path, '.git'), 'gitdir: /nonexistent/worktrees/worker-orphan\n');
      writeFileSync(join(info.path, 'dirty.txt'), 'kept\n');
      process.env.OMC_PRESERVE_DIRTY = '1';

      removeWorkerWorktree(teamName, 'worker-orphan', repoDir);

      expectPlainCopy(info.path);
    });

    it('refuses a dangling .git directory without OMC_PRESERVE_DIRTY and keeps its files', () => {
      const info = createWorkerWorktree(teamName, 'worker-dangling', repoDir);
      rmSync(info.path, { recursive: true, force: true });
      execFileSync('git', ['worktree', 'prune'], { cwd: repoDir, stdio: 'pipe' });
      mkdirSync(info.path, { recursive: true });
      writeFileSync(join(info.path, '.git'), 'gitdir: /nonexistent/worktrees/worker-dangling\n');
      writeFileSync(join(info.path, 'dirty.txt'), 'kept\n');

      expect(() => removeWorkerWorktree(teamName, 'worker-dangling', repoDir)).toThrow(/worktree_dirty/);
      expect(readFileSync(join(info.path, 'dirty.txt'), 'utf-8')).toBe('kept\n');
    });
  });
});
