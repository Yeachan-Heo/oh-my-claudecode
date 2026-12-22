import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  TeamPaths,
  absPath,
  assertTeamStatePathSafeSync,
  canonicalTeamStatePath,
  canonicalTeamStateRoot,
  normalizeTaskFileStem,
  teamStateRoot,
} from '../state-paths.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';

describe('state-paths task/mailbox normalization', () => {
  it('normalizes numeric task ids to task-<id>.json', () => {
    expect(normalizeTaskFileStem('1')).toBe('task-1');
    expect(TeamPaths.taskFile('demo', '1')).toContain('/tasks/task-1.json');
  });

  it('keeps canonical task stem unchanged', () => {
    expect(normalizeTaskFileStem('task-42')).toBe('task-42');
    expect(TeamPaths.taskFile('demo', 'task-42')).toContain('/tasks/task-42.json');
  });

  it('uses canonical JSON mailbox path', () => {
    expect(TeamPaths.mailbox('demo', 'worker-1')).toBe('.omc/state/team/demo/mailbox/worker-1.json');
  });

  it('preserves absolute paths when resolving team state files', () => {
    expect(absPath('/workspace', '/already/absolute/path')).toBe('/already/absolute/path');
  });
});

describe('canonicalTeamStatePath with a symlinked cwd', () => {
  it('maps an absolute state path under the symlinked cwd to the canonical state root', () => {
    const base = mkdtempSync(join(tmpdir(), 'state-paths-symlink-'));
    // An inherited OMC_STATE_DIR (developer or CI shell) would move getOmcRoot out of the working tree.
    const savedStateDir = process.env.OMC_STATE_DIR;
    delete process.env.OMC_STATE_DIR;
    clearWorktreeCache();
    try {
      const real = join(base, 'real-ws');
      const link = join(base, 'link-ws');
      mkdirSync(real);
      writeFileSync(join(real, '.omc-workspace'), '');
      symlinkSync(real, link);
      const rawRoot = teamStateRoot(link, 'demo');
      expect(canonicalTeamStatePath(link, rawRoot)).toBe(canonicalTeamStateRoot(link, 'demo'));
      expect(() => assertTeamStatePathSafeSync(link, rawRoot)).not.toThrow();
    } finally {
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
      clearWorktreeCache();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
