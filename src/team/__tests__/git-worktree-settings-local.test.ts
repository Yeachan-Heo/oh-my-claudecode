import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { createWorkerWorktree, removeWorkerWorktree, cleanupTeamWorktrees } from '../git-worktree.js';
import { installPostToolUseHook } from '../worker-commit-cadence.js';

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
