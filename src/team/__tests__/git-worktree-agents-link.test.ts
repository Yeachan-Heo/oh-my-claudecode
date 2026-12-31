// Reproduces D06085: installWorktreeRootAgents writes the generated worker overlay with writeFileSync
// to <worktree>/AGENTS.md. When AGENTS.md is a link to CLAUDE.md, that write changes the user's
// CLAUDE.md. Expected correct behavior: CLAUDE.md keeps its content whatever the overlay path does.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { execFileSync } from 'child_process';

import {
  composeRootAgents,
  createWorkerWorktree,
  installWorktreeRootAgents,
  removeWorkerWorktree,
  restoreWorktreeRootAgents,
} from '../../team/git-worktree.js';
import { teamOmcRoot } from '../../team/state-paths.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' });
}

describe.skipIf(process.platform === 'win32')('worktree root AGENTS.md overlay', () => {
  it('does not write the overlay through an AGENTS.md link into the user’s CLAUDE.md', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-d06085-')));
    roots.push(root);
    const repoRoot = join(root, 'repo');
    mkdirSync(repoRoot, { recursive: true });
    // A git repository gives the fixture its own .omc root instead of the one shared by every non-git directory under HOME.
    git(repoRoot, ['init', '-q']);
    const worktreePath = join(teamOmcRoot(repoRoot), 'worktrees', 'worker-1');
    mkdirSync(worktreePath, { recursive: true });
    const claudePath = join(worktreePath, 'CLAUDE.md');
    writeFileSync(claudePath, 'USER RULES\n', 'utf-8');
    symlinkSync('CLAUDE.md', join(worktreePath, 'AGENTS.md'));

    installWorktreeRootAgents('team-d06085', 'worker-1', repoRoot, worktreePath, 'OVERLAY\n');

    expect(readFileSync(claudePath, 'utf-8')).toBe('USER RULES\n');
    // The copy is a plain file: the overlay block, then the user's rules that the link pointed at.
    const agentsPath = join(worktreePath, 'AGENTS.md');
    expect(lstatSync(agentsPath).isSymbolicLink()).toBe(false);
    expect(readFileSync(agentsPath, 'utf-8')).toBe(composeRootAgents('OVERLAY\n', 'USER RULES\n'));
  });

  describe('AGENTS.md tracked as a symlink', () => {
    const teamName = 'team-link';
    const workerName = 'worker-link';
    let repoRoot: string;

    beforeEach(() => {
      repoRoot = realpathSync(mkdtempSync(join(tmpdir(), 'omc-agents-link-')));
      roots.push(repoRoot);
      git(repoRoot, ['init']);
      git(repoRoot, ['config', 'user.email', 'test@test.com']);
      git(repoRoot, ['config', 'user.name', 'Test']);
      writeFileSync(join(repoRoot, 'CLAUDE.md'), 'USER RULES\n', 'utf-8');
      symlinkSync('CLAUDE.md', join(repoRoot, 'AGENTS.md'));
      git(repoRoot, ['add', '.']);
      git(repoRoot, ['commit', '-m', 'Add root agents link']);
    });

    it('restores the link to the same target with a clean git status', () => {
      const info = createWorkerWorktree(teamName, workerName, repoRoot);
      const agentsPath = join(info.path, 'AGENTS.md');

      installWorktreeRootAgents(teamName, workerName, repoRoot, info.path, 'OVERLAY\n');
      expect(restoreWorktreeRootAgents(teamName, workerName, repoRoot, info.path)).toEqual({ restored: true });

      expect(lstatSync(agentsPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(agentsPath)).toBe('CLAUDE.md');
      expect(git(info.path, ['status', '--porcelain'])).toBe('');
    });

    it('removes the worktree after the overlay was installed', () => {
      const info = createWorkerWorktree(teamName, workerName, repoRoot);

      installWorktreeRootAgents(teamName, workerName, repoRoot, info.path, 'OVERLAY\n');
      expect(() => removeWorkerWorktree(teamName, workerName, repoRoot)).not.toThrow();

      expect(existsSync(info.path)).toBe(false);
    });

    it('restores a link whose target does not exist', () => {
      rmSync(join(repoRoot, 'AGENTS.md'));
      symlinkSync('MISSING.md', join(repoRoot, 'AGENTS.md'));
      git(repoRoot, ['add', '.']);
      git(repoRoot, ['commit', '-m', 'Dangling root agents link']);
      const info = createWorkerWorktree(teamName, workerName, repoRoot);
      const agentsPath = join(info.path, 'AGENTS.md');

      installWorktreeRootAgents(teamName, workerName, repoRoot, info.path, 'OVERLAY\n');
      expect(restoreWorktreeRootAgents(teamName, workerName, repoRoot, info.path)).toEqual({ restored: true });

      expect(lstatSync(agentsPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(agentsPath)).toBe('MISSING.md');
      expect(git(info.path, ['status', '--porcelain'])).toBe('');
    });

    it('keeps the link and the target file when the install was interrupted after the backup was written', () => {
      const info = createWorkerWorktree(teamName, workerName, repoRoot);
      const agentsPath = join(info.path, 'AGENTS.md');
      const claudePath = join(info.path, 'CLAUDE.md');
      installWorktreeRootAgents(teamName, workerName, repoRoot, info.path, 'OVERLAY\n');
      // The backup is written before the link is replaced, so an interruption leaves the link in place.
      rmSync(agentsPath);
      symlinkSync('CLAUDE.md', agentsPath);
      // A write through the link would change the modification time; content alone would not show it.
      const past = new Date('2000-01-01T00:00:00Z');
      utimesSync(claudePath, past, past);

      expect(restoreWorktreeRootAgents(teamName, workerName, repoRoot, info.path)).toEqual({ restored: true });

      expect(lstatSync(agentsPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(agentsPath)).toBe('CLAUDE.md');
      expect(readFileSync(claudePath, 'utf-8')).toBe('USER RULES\n');
      expect(statSync(claudePath).mtimeMs).toBe(past.getTime());
    });

    it('reports agents_dirty and keeps a link the worker pointed at a missing target', () => {
      const info = createWorkerWorktree(teamName, workerName, repoRoot);
      const agentsPath = join(info.path, 'AGENTS.md');
      installWorktreeRootAgents(teamName, workerName, repoRoot, info.path, 'OVERLAY\n');
      rmSync(agentsPath);
      symlinkSync('NOWY.md', agentsPath);

      expect(restoreWorktreeRootAgents(teamName, workerName, repoRoot, info.path)).toEqual({ restored: false, reason: 'agents_dirty' });

      expect(lstatSync(agentsPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(agentsPath)).toBe('NOWY.md');
    });

    it('keeps the original link target when the overlay is installed again', () => {
      const info = createWorkerWorktree(teamName, workerName, repoRoot);
      const agentsPath = join(info.path, 'AGENTS.md');
      installWorktreeRootAgents(teamName, workerName, repoRoot, info.path, 'OVERLAY\n');
      installWorktreeRootAgents(teamName, workerName, repoRoot, info.path, 'OVERLAY 2\n');

      expect(restoreWorktreeRootAgents(teamName, workerName, repoRoot, info.path)).toEqual({ restored: true });

      expect(lstatSync(agentsPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(agentsPath)).toBe('CLAUDE.md');
      expect(git(info.path, ['status', '--porcelain'])).toBe('');
    });

    it('refuses a reinstall over a link to a missing target', () => {
      const info = createWorkerWorktree(teamName, workerName, repoRoot);
      const link = join(info.path, 'AGENTS.md');
      const install = () => installWorktreeRootAgents(teamName, workerName, repoRoot, info.path, 'OVERLAY\n');
      install();
      rmSync(link);
      symlinkSync('NOWY.md', link);

      expect(install).toThrow(/agents_dirty/);
      expect(readlinkSync(link)).toBe('NOWY.md');
    });

    it('reports agents_dirty and keeps a link to an existing file outside the worktree without touching that file', () => {
      const info = createWorkerWorktree(teamName, workerName, repoRoot);
      const agentsPath = join(info.path, 'AGENTS.md');
      const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-agents-outside-')));
      roots.push(outsideDir);
      const outsidePath = join(outsideDir, 'NOTES.md');
      writeFileSync(outsidePath, 'OUTSIDE\n', 'utf-8');
      installWorktreeRootAgents(teamName, workerName, repoRoot, info.path, 'OVERLAY\n');
      rmSync(agentsPath);
      symlinkSync(outsidePath, agentsPath);

      expect(restoreWorktreeRootAgents(teamName, workerName, repoRoot, info.path)).toEqual({ restored: false, reason: 'agents_dirty' });
      // The backup is kept, so the same report comes again on the next restore.
      expect(restoreWorktreeRootAgents(teamName, workerName, repoRoot, info.path)).toEqual({ restored: false, reason: 'agents_dirty' });

      expect(lstatSync(agentsPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(agentsPath)).toBe(outsidePath);
      expect(readFileSync(outsidePath, 'utf-8')).toBe('OUTSIDE\n');
    });

    it('refuses to remove a worktree whose AGENTS.md links outside it, without a path traversal error', () => {
      const info = createWorkerWorktree(teamName, workerName, repoRoot);
      const agentsPath = join(info.path, 'AGENTS.md');
      const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-agents-outside-')));
      roots.push(outsideDir);
      const outsidePath = join(outsideDir, 'NOTES.md');
      writeFileSync(outsidePath, 'OUTSIDE\n', 'utf-8');
      installWorktreeRootAgents(teamName, workerName, repoRoot, info.path, 'OVERLAY\n');
      rmSync(agentsPath);
      symlinkSync(outsidePath, agentsPath);

      let thrown: (Error & { code?: string }) | undefined;
      try {
        removeWorkerWorktree(teamName, workerName, repoRoot);
      } catch (error) {
        thrown = error as Error & { code?: string };
      }
      expect(thrown?.code).toBe('agents_dirty');

      expect(existsSync(info.path)).toBe(true);
      expect(readFileSync(outsidePath, 'utf-8')).toBe('OUTSIDE\n');
    });

    it('reports agents_dirty when the worker edits the installed overlay', () => {
      const info = createWorkerWorktree(teamName, workerName, repoRoot);
      const agentsPath = join(info.path, 'AGENTS.md');
      installWorktreeRootAgents(teamName, workerName, repoRoot, info.path, 'OVERLAY\n');
      writeFileSync(agentsPath, 'EDITED\n', 'utf-8');

      expect(restoreWorktreeRootAgents(teamName, workerName, repoRoot, info.path)).toEqual({ restored: false, reason: 'agents_dirty' });

      expect(readFileSync(agentsPath, 'utf-8')).toBe('EDITED\n');
    });
  });
});
