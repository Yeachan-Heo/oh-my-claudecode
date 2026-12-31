import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { checkMergeConflicts, mergeWorkerBranch, mergeAllWorkerBranches, configureHarnessMergeAttributes, removeHarnessMergeAttributes, HARNESS_MERGE_PATHS } from '../merge-coordinator.js';
import { canonicalConfigKey, mergeConfigArgs, postMergeHookConfigOverrides } from '../merge-config.js';
import { createWorkerWorktree, cleanupTeamWorktrees } from '../git-worktree.js';

describe('harness merge ledger', () => {
  let repoDir: string;

  const ledgerPath = (): string => join(repoDir, '.git', 'omc-harness-merge.json');
  const attributesText = (): string => readFileSync(join(repoDir, '.git', 'info', 'attributes'), 'utf-8');
  const localDriver = (): string | undefined => {
    try {
      return execFileSync('git', ['config', '--local', '--get', 'merge.ours.driver'], { cwd: repoDir, encoding: 'utf-8', stdio: 'pipe' }).trim();
    } catch {
      return undefined;
    }
  };

  beforeEach(() => {
    repoDir = mkdtempSync(join(tmpdir(), 'merge-ledger-'));
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'pipe' });
    writeFileSync(join(repoDir, 'README.md'), '# Test\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir, stdio: 'pipe' });
  });

  afterEach(() => {
    rmSync(repoDir, { recursive: true, force: true });
  });

  it('restores the driver recorded before OMC when the only lease belongs to a dead process', () => {
    configureHarnessMergeAttributes(repoDir);
    const recorded = JSON.parse(readFileSync(ledgerPath(), 'utf-8'));
    writeFileSync(ledgerPath(), JSON.stringify({ ...recorded, leases: ['999999999:1'], driver: 'user-driver' }));
    const lease = configureHarnessMergeAttributes(repoDir);
    removeHarnessMergeAttributes(repoDir, lease);
    expect(localDriver()).toBe('user-driver');
    expect(attributesText()).not.toContain('merge=ours');
    expect(existsSync(ledgerPath())).toBe(false);
  });

  it('keeps the attributes and the driver while another team still holds a lease', () => {
    const teamA = configureHarnessMergeAttributes(repoDir);
    const teamB = configureHarnessMergeAttributes(repoDir);
    removeHarnessMergeAttributes(repoDir, teamA);
    expect(localDriver()).toBe('true');
    expect(attributesText()).toContain('AGENTS.md merge=ours');
    expect(JSON.parse(readFileSync(ledgerPath(), 'utf-8')).leases).toEqual([teamB]);
    removeHarnessMergeAttributes(repoDir, teamB);
    expect(localDriver()).toBeUndefined();
    expect(attributesText()).not.toContain('merge=ours');
    expect(existsSync(ledgerPath())).toBe(false);
  });

  it('leaves a driver the user set in the repo config alone', () => {
    execFileSync('git', ['config', '--local', 'merge.ours.driver', 'user-driver'], { cwd: repoDir, stdio: 'pipe' });
    const lease = configureHarnessMergeAttributes(repoDir);
    expect(localDriver()).toBe('user-driver');
    removeHarnessMergeAttributes(repoDir, lease);
    expect(localDriver()).toBe('user-driver');
  });
});

describe('harness merge driver scope', () => {
  let repoDir: string;
  let globalDir: string;
  let previousGlobalConfig: string | undefined;

  const localDriver = (): string | undefined => {
    try {
      return execFileSync('git', ['config', '--local', '--get', 'merge.ours.driver'], { cwd: repoDir, encoding: 'utf-8', stdio: 'pipe' }).trim();
    } catch {
      return undefined;
    }
  };

  beforeEach(() => {
    repoDir = mkdtempSync(join(tmpdir(), 'merge-driver-scope-'));
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'pipe' });
    writeFileSync(join(repoDir, 'README.md'), '# Test\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir, stdio: 'pipe' });
    globalDir = mkdtempSync(join(tmpdir(), 'merge-driver-global-'));
    writeFileSync(join(globalDir, 'gitconfig'), '[merge "ours"]\n\tdriver = global-driver\n');
    previousGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = join(globalDir, 'gitconfig');
  });

  afterEach(() => {
    if (previousGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previousGlobalConfig;
    rmSync(globalDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });

  it('does not copy a driver set only in the global config into the repo on restore', () => {
    const lease = configureHarnessMergeAttributes(repoDir);
    removeHarnessMergeAttributes(repoDir, lease);
    expect(localDriver()).toBeUndefined();
  });
});

describe('merge-coordinator', () => {
  let repoDir: string;
  const teamName = 'test-merge';

  beforeEach(() => {
    repoDir = mkdtempSync(join(tmpdir(), 'merge-coord-test-'));
    // Initialize git repo with initial commit
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'pipe' });
    writeFileSync(join(repoDir, 'README.md'), '# Test\n');
    writeFileSync(join(repoDir, 'file1.ts'), 'export const x = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir, stdio: 'pipe' });
  });

  afterEach(() => {
    try { cleanupTeamWorktrees(teamName, repoDir); } catch { /* ignore */ }
    // Make sure we're on main branch before cleanup
    try { execFileSync('git', ['checkout', 'master'], { cwd: repoDir, stdio: 'pipe' }); } catch {
      try { execFileSync('git', ['checkout', 'main'], { cwd: repoDir, stdio: 'pipe' }); } catch { /* ignore */ }
    }
    rmSync(repoDir, { recursive: true, force: true });
  });

  function getMainBranch(): string {
    try {
      return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: repoDir, encoding: 'utf-8', stdio: 'pipe'
      }).trim();
    } catch {
      return 'master';
    }
  }

  describe('checkMergeConflicts', () => {
    it('returns empty for non-conflicting branches', () => {
      const main = getMainBranch();
      const wt = createWorkerWorktree(teamName, 'worker1', repoDir);

      // Make a change in the worktree on a different file
      writeFileSync(join(wt.path, 'new-file.ts'), 'export const y = 2;\n');
      execFileSync('git', ['add', '.'], { cwd: wt.path, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Add new file'], { cwd: wt.path, stdio: 'pipe' });

      const conflicts = checkMergeConflicts(wt.branch, main, repoDir);
      expect(conflicts).toEqual([]);
    });

    it('detects potentially conflicting files', () => {
      const main = getMainBranch();
      const wt = createWorkerWorktree(teamName, 'worker1', repoDir);

      // Change same file in worktree
      writeFileSync(join(wt.path, 'file1.ts'), 'export const x = 100;\n');
      execFileSync('git', ['add', '.'], { cwd: wt.path, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Change file1'], { cwd: wt.path, stdio: 'pipe' });

      // Change same file in main
      writeFileSync(join(repoDir, 'file1.ts'), 'export const x = 200;\n');
      execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Change file1 in main'], { cwd: repoDir, stdio: 'pipe' });

      const conflicts = checkMergeConflicts(wt.branch, main, repoDir);
      expect(conflicts).toContain('file1.ts');
    });

    it('returns the file path, not message text, for modify/delete conflicts', () => {
      writeFileSync(join(repoDir, 'foo.txt'), 'base\n');
      execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Add foo'], { cwd: repoDir, stdio: 'pipe' });
      const main = getMainBranch();
      const wt = createWorkerWorktree(teamName, 'worker1', repoDir);

      writeFileSync(join(wt.path, 'foo.txt'), 'worker edit\n');
      execFileSync('git', ['add', '.'], { cwd: wt.path, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Worker edits foo'], { cwd: wt.path, stdio: 'pipe' });

      execFileSync('git', ['rm', '-q', 'foo.txt'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Main deletes foo'], { cwd: repoDir, stdio: 'pipe' });

      expect(checkMergeConflicts(wt.branch, main, repoDir)).toEqual(['foo.txt']);
    });

    it('returns the path left in the tree for rename/delete conflicts', () => {
      const main = getMainBranch();
      const wt = createWorkerWorktree(teamName, 'worker1', repoDir);

      execFileSync('git', ['mv', 'file1.ts', 'renamed.ts'], { cwd: wt.path, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Worker renames file1'], { cwd: wt.path, stdio: 'pipe' });

      execFileSync('git', ['rm', '-q', 'file1.ts'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Main deletes file1'], { cwd: repoDir, stdio: 'pipe' });

      expect(checkMergeConflicts(wt.branch, main, repoDir)).toEqual(['renamed.ts']);
    });

    it('returns both new paths for rename/rename conflicts', () => {
      const main = getMainBranch();
      const wt = createWorkerWorktree(teamName, 'worker1', repoDir);

      execFileSync('git', ['mv', 'file1.ts', 'worker-name.ts'], { cwd: wt.path, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Worker renames file1'], { cwd: wt.path, stdio: 'pipe' });

      execFileSync('git', ['mv', 'file1.ts', 'main-name.ts'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Main renames file1'], { cwd: repoDir, stdio: 'pipe' });

      expect(checkMergeConflicts(wt.branch, main, repoDir).sort()).toEqual(['main-name.ts', 'worker-name.ts']);
    });

    it('returns the directory path for file/directory conflicts', () => {
      const main = getMainBranch();
      const wt = createWorkerWorktree(teamName, 'worker1', repoDir);

      writeFileSync(join(wt.path, 'dir1'), 'worker file\n');
      execFileSync('git', ['add', '.'], { cwd: wt.path, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Worker adds file dir1'], { cwd: wt.path, stdio: 'pipe' });

      mkdirSync(join(repoDir, 'dir1'));
      writeFileSync(join(repoDir, 'dir1', 'inner.ts'), 'export const z = 3;\n');
      execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Main adds directory dir1'], { cwd: repoDir, stdio: 'pipe' });

      expect(checkMergeConflicts(wt.branch, main, repoDir)).toContain('dir1');
    });

    it('keeps the user locale environment for merge drivers', () => {
      writeFileSync(join(repoDir, '.gitattributes'), 'file1.ts merge=keep\n');
      execFileSync('git', ['add', '.gitattributes'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Add merge driver attributes'], { cwd: repoDir, stdio: 'pipe' });
      const driver = join(repoDir, '.git', 'locale-driver');
      const marker = join(repoDir, '.git', 'locale-driver-env');
      writeFileSync(driver, [
        '#!/bin/sh',
        `printf '%s\\n' "$LC_ALL" "$LC_CTYPE" "$LC_COLLATE" "$LANGUAGE" > ${JSON.stringify(marker)}`,
        'cat "$3" > "$2"',
        'exit 0',
        '',
      ].join('\n'), { mode: 0o755 });
      execFileSync('git', ['config', 'merge.keep.driver', `${driver} %O %A %B`], { cwd: repoDir, stdio: 'pipe' });
      const main = getMainBranch();
      const wt = createWorkerWorktree(teamName, 'worker1', repoDir);
      writeFileSync(join(wt.path, 'file1.ts'), 'export const x = 100;\n');
      execFileSync('git', ['commit', '-am', 'Worker change'], { cwd: wt.path, stdio: 'pipe' });
      writeFileSync(join(repoDir, 'file1.ts'), 'export const x = 200;\n');
      execFileSync('git', ['commit', '-am', 'Main change'], { cwd: repoDir, stdio: 'pipe' });
      const saved = {
        LC_ALL: process.env.LC_ALL,
        LC_CTYPE: process.env.LC_CTYPE,
        LC_COLLATE: process.env.LC_COLLATE,
        LANGUAGE: process.env.LANGUAGE,
      };
      try {
        process.env.LC_ALL = 'de_DE.UTF-8';
        process.env.LC_CTYPE = 'de_DE.UTF-8';
        process.env.LC_COLLATE = 'de_DE.UTF-8';
        process.env.LANGUAGE = 'de';
        expect(checkMergeConflicts(wt.branch, main, repoDir)).toEqual([]);
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
      expect(readFileSync(marker, 'utf8')).toBe('de_DE.UTF-8\nde_DE.UTF-8\nde_DE.UTF-8\nde\n');
    });

    it('returns every conflicting path of a mixed conflict set', () => {
      const main = getMainBranch();
      const wt = createWorkerWorktree(teamName, 'worker1', repoDir);

      execFileSync('git', ['mv', 'file1.ts', 'worker-name.ts'], { cwd: wt.path, stdio: 'pipe' });
      writeFileSync(join(wt.path, 'README.md'), '# Worker\n');
      execFileSync('git', ['commit', '-am', 'Worker renames file1 and edits README'], { cwd: wt.path, stdio: 'pipe' });

      execFileSync('git', ['mv', 'file1.ts', 'main-name.ts'], { cwd: repoDir, stdio: 'pipe' });
      writeFileSync(join(repoDir, 'README.md'), '# Main\n');
      execFileSync('git', ['commit', '-am', 'Main renames file1 and edits README'], { cwd: repoDir, stdio: 'pipe' });

      expect(checkMergeConflicts(wt.branch, main, repoDir).sort()).toEqual(['README.md', 'main-name.ts', 'worker-name.ts']);
    });
  });

  describe('mergeWorkerBranch', () => {
    it('succeeds for clean merge', () => {
      const main = getMainBranch();
      const wt = createWorkerWorktree(teamName, 'worker1', repoDir);

      // Make a change in worktree
      writeFileSync(join(wt.path, 'worker-file.ts'), 'export const z = 3;\n');
      execFileSync('git', ['add', '.'], { cwd: wt.path, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Worker change'], { cwd: wt.path, stdio: 'pipe' });

      const result = mergeWorkerBranch(wt.branch, main, repoDir);
      expect(result.success).toBe(true);
      expect(result.mergeCommit).toBeTruthy();
      expect(result.conflicts).toEqual([]);
    });

    it('fails and aborts on conflict', () => {
      const main = getMainBranch();
      const wt = createWorkerWorktree(teamName, 'worker1', repoDir);

      // Conflicting changes
      writeFileSync(join(wt.path, 'file1.ts'), 'export const x = 100;\n');
      execFileSync('git', ['add', '.'], { cwd: wt.path, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Worker change file1'], { cwd: wt.path, stdio: 'pipe' });

      writeFileSync(join(repoDir, 'file1.ts'), 'export const x = 200;\n');
      execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Main change file1'], { cwd: repoDir, stdio: 'pipe' });

      const result = mergeWorkerBranch(wt.branch, main, repoDir);
      expect(result.success).toBe(false);
      // Verify merge was aborted (repo is not in merge state)
      expect(() => {
        execFileSync('git', ['status'], { cwd: repoDir, stdio: 'pipe' });
      }).not.toThrow();
    });

    it('does not abort a merge the user already had in progress when the tree is refused', () => {
      const main = getMainBranch();
      execFileSync('git', ['checkout', '-q', '-b', 'user-side'], { cwd: repoDir, stdio: 'pipe' });
      writeFileSync(join(repoDir, 'file1.ts'), 'export const x = 2;\n');
      execFileSync('git', ['commit', '-am', 'User side change'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['checkout', '-q', main], { cwd: repoDir, stdio: 'pipe' });
      writeFileSync(join(repoDir, 'file1.ts'), 'export const x = 3;\n');
      execFileSync('git', ['commit', '-am', 'Main change'], { cwd: repoDir, stdio: 'pipe' });

      // The user's own merge stops on a conflict and leaves MERGE_HEAD behind.
      expect(() => {
        execFileSync('git', ['merge', '--no-edit', 'user-side'], { cwd: repoDir, stdio: 'pipe' });
      }).toThrow();
      const mergeHead = join(repoDir, '.git', 'MERGE_HEAD');
      expect(existsSync(mergeHead)).toBe(true);

      execFileSync('git', ['branch', 'wkr-clean', 'user-side'], { cwd: repoDir, stdio: 'pipe' });
      const result = mergeWorkerBranch('wkr-clean', main, repoDir);

      expect(result.success).toBe(false);
      expect(existsSync(mergeHead)).toBe(true);
    });

    it('does not abort a no-commit merge the user has in progress when git refuses a new merge', () => {
      const main = getMainBranch();
      execFileSync('git', ['checkout', '-q', '-b', 'user-side'], { cwd: repoDir, stdio: 'pipe' });
      writeFileSync(join(repoDir, 'file1.ts'), 'export const x = 4;\n');
      execFileSync('git', ['commit', '-am', 'User side change'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['checkout', '-q', main], { cwd: repoDir, stdio: 'pipe' });
      writeFileSync(join(repoDir, 'file1.ts'), 'export const x = 4;\n');
      execFileSync('git', ['commit', '-am', 'Same change on main'], { cwd: repoDir, stdio: 'pipe' });

      // The user's no-commit merge has nothing left to change: the index equals HEAD and MERGE_HEAD exists.
      execFileSync('git', ['merge', '--no-commit', '--no-ff', 'user-side'], { cwd: repoDir, stdio: 'pipe' });
      const mergeHead = join(repoDir, '.git', 'MERGE_HEAD');
      expect(existsSync(mergeHead)).toBe(true);

      execFileSync('git', ['branch', 'wkr-same', 'user-side'], { cwd: repoDir, stdio: 'pipe' });
      const result = mergeWorkerBranch('wkr-same', main, repoDir);

      expect(result.success).toBe(false);
      expect(existsSync(mergeHead)).toBe(true);
    });
  });

  describe('mergeAllWorkerBranches', () => {
    it('returns empty for team with no worktrees', () => {
      const results = mergeAllWorkerBranches(teamName, repoDir);
      expect(results).toEqual([]);
    });

    it('merges multiple worker branches', () => {
      const main = getMainBranch();
      const wt1 = createWorkerWorktree(teamName, 'worker1', repoDir);
      const wt2 = createWorkerWorktree(teamName, 'worker2', repoDir);

      // Different files in each worktree
      writeFileSync(join(wt1.path, 'worker1-file.ts'), 'export const a = 1;\n');
      execFileSync('git', ['add', '.'], { cwd: wt1.path, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Worker 1 change'], { cwd: wt1.path, stdio: 'pipe' });

      writeFileSync(join(wt2.path, 'worker2-file.ts'), 'export const b = 2;\n');
      execFileSync('git', ['add', '.'], { cwd: wt2.path, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'Worker 2 change'], { cwd: wt2.path, stdio: 'pipe' });

      const results = mergeAllWorkerBranches(teamName, repoDir, main);
      expect(results).toHaveLength(2);
      expect(results.every(r => r.success)).toBe(true);
    });
  });
});

describe('harness-file auto-merge (#3224)', () => {
  let repoDir: string;

  beforeEach(() => {
    repoDir = mkdtempSync(join(tmpdir(), 'harness-merge-test-'));
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'pipe' });
    // Base tree with a tracked harness file (AGENTS.md) and a task file.
    writeFileSync(join(repoDir, 'AGENTS.md'), 'base agents\n');
    writeFileSync(join(repoDir, 'app.ts'), 'export const x = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir, stdio: 'pipe' });
  });

  afterEach(() => {
    rmSync(repoDir, { recursive: true, force: true });
  });

  function mainBranch(): string {
    return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: repoDir, encoding: 'utf-8', stdio: 'pipe',
    }).trim();
  }

  function commitAll(cwd: string, message: string): void {
    execFileSync('git', ['add', '-A'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', message], { cwd, stdio: 'pipe' });
  }

  function attributesText(): string {
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: repoDir, encoding: 'utf-8', stdio: 'pipe' }).trim();
    return readFileSync(join(repoDir, commonDir, 'info', 'attributes'), 'utf-8');
  }

  it('removeHarnessMergeAttributes keeps the driver and attribute lines the user set before OMC', () => {
    execFileSync('sh', ['-c', 'printf "AGENTS.md merge=ours\\n" >> "$(git rev-parse --git-common-dir)/info/attributes"'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'merge.ours.driver', 'custom-driver'], { cwd: repoDir, stdio: 'pipe' });

    removeHarnessMergeAttributes(repoDir, configureHarnessMergeAttributes(repoDir));

    expect(execFileSync('git', ['config', '--get', 'merge.ours.driver'], { cwd: repoDir, encoding: 'utf-8', stdio: 'pipe' }).trim()).toBe('custom-driver');
    expect(attributesText()).toContain('AGENTS.md merge=ours');
    expect(attributesText()).not.toContain('.claude/** merge=ours');
  });

  it('keeps the attributes while a second team still holds them', () => {
    const first = configureHarnessMergeAttributes(repoDir);
    const second = configureHarnessMergeAttributes(repoDir);
    removeHarnessMergeAttributes(repoDir, first);
    expect(attributesText()).toContain('.claude/** merge=ours');

    removeHarnessMergeAttributes(repoDir, second);
    expect(attributesText()).not.toContain('.claude/** merge=ours');
    expect(() => execFileSync('git', ['config', '--get', 'merge.ours.driver'], { cwd: repoDir, stdio: 'pipe' })).toThrow();
  });

  it('configureHarnessMergeAttributes registers the driver and is idempotent', () => {
    configureHarnessMergeAttributes(repoDir);
    configureHarnessMergeAttributes(repoDir);

    const driver = execFileSync('git', ['config', '--get', 'merge.ours.driver'], {
      cwd: repoDir, encoding: 'utf-8', stdio: 'pipe',
    }).trim();
    expect(driver).toBe('true');

    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: repoDir, encoding: 'utf-8', stdio: 'pipe',
    }).trim();
    const attrPath = join(repoDir, commonDir, 'info', 'attributes');
    const lines = readFileSync(attrPath, 'utf-8').split('\n').filter((l) => l.trim());
    for (const p of HARNESS_MERGE_PATHS) {
      // Each harness path appears exactly once despite two calls.
      expect(lines.filter((l) => l === `${p} merge=ours`)).toHaveLength(1);
    }
  });

  it('auto-resolves AGENTS.md conflict so disjoint task work still merges', () => {
    const main = mainBranch();

    // Worker branch: per-worker AGENTS.md overlay + real disjoint work.
    execFileSync('git', ['checkout', '-q', '-b', 'wkr'], { cwd: repoDir, stdio: 'pipe' });
    writeFileSync(join(repoDir, 'AGENTS.md'), 'worker overlay\n');
    writeFileSync(join(repoDir, 'feature.ts'), 'export const y = 2;\n');
    commitAll(repoDir, 'worker change');

    // Leader branch independently changed the same harness file (e.g. an
    // earlier worker already merged its overlay).
    execFileSync('git', ['checkout', '-q', main], { cwd: repoDir, stdio: 'pipe' });
    writeFileSync(join(repoDir, 'AGENTS.md'), 'leader overlay\n');
    commitAll(repoDir, 'leader change');

    // Without the driver this is a hard AGENTS.md conflict.
    expect(checkMergeConflicts('wkr', main, repoDir)).toContain('AGENTS.md');

    configureHarnessMergeAttributes(repoDir);

    const result = mergeWorkerBranch('wkr', main, repoDir);
    expect(result.success).toBe(true);
    expect(result.conflicts).toEqual([]);
    // The real task work survived the merge.
    expect(readFileSync(join(repoDir, 'feature.ts'), 'utf-8')).toContain('export const y = 2;');
    // Harness file kept the leader-side ("ours") content.
    expect(readFileSync(join(repoDir, 'AGENTS.md'), 'utf-8')).toBe('leader overlay\n');
  });

  it('still fails on genuine conflicts in task files', () => {
    const main = mainBranch();

    execFileSync('git', ['checkout', '-q', '-b', 'wkr2'], { cwd: repoDir, stdio: 'pipe' });
    writeFileSync(join(repoDir, 'app.ts'), 'export const x = 100;\n');
    commitAll(repoDir, 'worker task change');

    execFileSync('git', ['checkout', '-q', main], { cwd: repoDir, stdio: 'pipe' });
    writeFileSync(join(repoDir, 'app.ts'), 'export const x = 200;\n');
    commitAll(repoDir, 'leader task change');

    configureHarnessMergeAttributes(repoDir);

    const result = mergeWorkerBranch('wkr2', main, repoDir);
    expect(result.success).toBe(false);
    expect(result.conflicts).toContain('app.ts');
  });
});

describe('config-defined post-merge hook suppression', () => {
  let repoDir: string;
  const git = (...args: string[]): void => {
    execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' });
  };

  beforeEach(() => {
    repoDir = mkdtempSync(join(tmpdir(), 'merge-config-hooks-'));
    git('init');
  });

  afterEach(() => {
    rmSync(repoDir, { recursive: true, force: true });
  });

  it('returns nothing when no config-defined hook listens for post-merge', () => {
    git('config', 'hook.other.command', 'true');
    git('config', '--add', 'hook.other.event', 'pre-merge-commit');
    expect(postMergeHookConfigOverrides(repoDir)).toEqual({ args: [], env: {} });
  });

  it('resets each matching event list and restores the other events in order, preserving hook name case', () => {
    git('config', 'hook.single.command', 'true');
    git('config', '--add', 'hook.single.event', 'post-merge');
    git('config', 'hook.MultiHook.command', 'true');
    git('config', '--add', 'hook.MultiHook.event', 'post-merge');
    git('config', '--add', 'hook.MultiHook.event', 'pre-merge-commit');

    expect(postMergeHookConfigOverrides(repoDir)).toEqual({
      args: [
        '-c', 'hook.single.event=',
        '-c', 'hook.MultiHook.event=',
        '-c', 'hook.MultiHook.event=pre-merge-commit',
      ],
      env: {},
    });
  });

  it('re-emits the other hooks of a shared event so their relative order survives suppression', () => {
    git('config', 'hook.setup.command', 'true');
    git('config', '--add', 'hook.setup.event', 'pre-merge-commit');
    git('config', '--add', 'hook.setup.event', 'post-merge');
    git('config', 'hook.validate.command', 'true');
    git('config', '--add', 'hook.validate.event', 'pre-merge-commit');

    expect(postMergeHookConfigOverrides(repoDir)).toEqual({
      args: [
        '-c', 'hook.setup.event=',
        '-c', 'hook.validate.event=',
        '-c', 'hook.setup.event=pre-merge-commit',
        '-c', 'hook.validate.event=pre-merge-commit',
      ],
      env: {},
    });
  });

  it('applies empty event resets from the config before deciding', () => {
    git('config', 'hook.cleared.command', 'true');
    git('config', '--add', 'hook.cleared.event', 'post-merge');
    git('config', '--add', 'hook.cleared.event', '');
    git('config', 'hook.after-reset.command', 'true');
    git('config', '--add', 'hook.after-reset.event', 'post-merge');
    git('config', '--add', 'hook.after-reset.event', '');
    git('config', '--add', 'hook.after-reset.event', 'pre-merge-commit');
    git('config', '--add', 'hook.after-reset.event', 'post-merge');

    expect(postMergeHookConfigOverrides(repoDir)).toEqual({
      args: [
        '-c', 'hook.after-reset.event=',
        '-c', 'hook.after-reset.event=pre-merge-commit',
      ],
      env: {},
    });
  });

  it('uses --config-env for a hook name containing equals', () => {
    git('config', 'hook.a=b.command', 'true');
    git('config', '--add', 'hook.a=b.event', 'post-merge');
    git('config', '--add', 'hook.a=b.event', 'pre-merge-commit');

    const overrides = postMergeHookConfigOverrides(repoDir);
    expect(overrides.args).toEqual([
      '--config-env=hook.a=b.event=OMC_HOOK_EVENT_0',
      '--config-env=hook.a=b.event=OMC_HOOK_EVENT_1',
    ]);
    expect(overrides.env).toEqual({
      OMC_HOOK_EVENT_0: '',
      OMC_HOOK_EVENT_1: 'pre-merge-commit',
    });
  });
});

describe('merge config alias comparison', () => {
  it('compares gpg.program and gpg.openpgp.program as one effective setting in config order', () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'merge-config-alias-'));
    try {
      execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['config', 'gpg.openpgp.program', 'shared-signer'], { cwd: repoDir, stdio: 'pipe' });
      expect(mergeConfigArgs(repoDir, [
        { key: 'gpg.program', value: 'include-signer' },
        { key: 'gpg.openpgp.program', value: 'shared-signer' },
      ]).args).toEqual([]);
      execFileSync('git', ['config', '--unset', 'gpg.openpgp.program'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['config', 'gpg.program', 'shared-signer'], { cwd: repoDir, stdio: 'pipe' });
      expect(mergeConfigArgs(repoDir, [
        { key: 'gpg.openpgp.program', value: 'include-signer' },
        { key: 'gpg.program', value: 'shared-signer' },
      ]).args).toEqual([]);
      expect(mergeConfigArgs(repoDir, [
        { key: 'gpg.openpgp.program', value: 'include-signer' },
        { key: 'gpg.program', value: 'other-signer' },
      ]).args).toEqual([
        '-c', 'gpg.openpgp.program=include-signer',
        '-c', 'gpg.program=other-signer',
      ]);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

describe('config key canonicalization', () => {
  it('folds only ASCII letters like Git config keys', () => {
    expect(canonicalConfigKey('MERGE.VERIFYSIGNATURES')).toBe('merge.verifysignatures');
    expect(canonicalConfigKey('Branch.FEATURE.MergeOptions')).toBe('branch.FEATURE.mergeoptions');
    expect(canonicalConfigKey('GPG.\u212aEY')).toBe('gpg.\u212aey');
  });
});
