/**
 * Regression tests for issue #3937: state root split is undetectable from legacy branch.
 *
 * The dual-directory warning previously lived only inside the `if (OMC_STATE_DIR)` branch,
 * so the misconfigured half (legacy) was silent. This test covers all four branches:
 *  - centralized, no sibling (no warning)
 *  - centralized, sibling exists (warn, using centralized)
 *  - legacy, no sibling (no warning)
 *  - legacy, sibling exists discovered via settings.json env (warn, using legacy)
 *  - legacy, sibling exists but undiscoverable (silent — no false warning)
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { getOmcRoot, clearWorktreeCache, clearDualDirWarnings, getProjectIdentifier } from '../worktree-paths.js';

describe('getOmcRoot inside a team container', () => {
  const KEYS = ['OMC_TEAM_IN_CONTAINER', 'OMC_TEAM_STATE_ROOT', 'OMC_TEAM_LEADER_CWD', 'OMC_STATE_DIR'] as const;
  let saved: Record<string, string | undefined>;
  let base: string;

  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    base = mkdtempSync(join(homedir(), 'team-container-root-'));
    delete process.env.OMC_STATE_DIR;
    clearWorktreeCache();
  });

  afterEach(() => {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    clearWorktreeCache();
    rmSync(base, { recursive: true, force: true });
  });

  it('takes the leader OMC root from the mounted team state root for the leader directory, with no git or HOME lookup', () => {
    const omcRoot = join(base, 'omc');
    const leaderCwd = join(base, 'leader');
    mkdirSync(leaderCwd, { recursive: true });
    process.env.OMC_TEAM_IN_CONTAINER = '1';
    process.env.OMC_TEAM_STATE_ROOT = join(omcRoot, 'state', 'team', 'demo');
    process.env.OMC_TEAM_LEADER_CWD = leaderCwd;
    expect(getOmcRoot(leaderCwd)).toBe(omcRoot);
  });

  it('roots a worker worktree under its own .omc when the container masks git, not under the home directory', () => {
    const worktree = join(base, 'worktree');
    mkdirSync(worktree, { recursive: true });
    process.env.OMC_TEAM_IN_CONTAINER = '1';
    process.env.OMC_TEAM_STATE_ROOT = join(base, 'omc', 'state', 'team', 'demo');
    process.env.OMC_TEAM_LEADER_CWD = join(base, 'leader');
    expect(getOmcRoot(worktree)).toBe(join(worktree, '.omc'));
  });

  it('lets OMC_STATE_DIR decide before the worktree .omc inside a container', () => {
    const worktree = join(base, 'worktree');
    mkdirSync(worktree, { recursive: true });
    process.env.OMC_STATE_DIR = join(base, 'central');
    process.env.OMC_TEAM_IN_CONTAINER = '1';
    process.env.OMC_TEAM_STATE_ROOT = join(base, 'omc', 'state', 'team', 'demo');
    process.env.OMC_TEAM_LEADER_CWD = join(base, 'leader');
    expect(getOmcRoot(worktree).startsWith(join(base, 'central'))).toBe(true);
  });

  it('keeps a worker worktree on the root the host resolves, not on the leader root', () => {
    const omcRoot = join(base, 'omc');
    const worktree = join(base, 'worktree');
    mkdirSync(worktree, { recursive: true });
    execFileSync('git', ['init', '-q', worktree]);
    delete process.env.OMC_TEAM_IN_CONTAINER;
    const hostRoot = getOmcRoot(worktree);
    process.env.OMC_TEAM_IN_CONTAINER = '1';
    process.env.OMC_TEAM_STATE_ROOT = join(omcRoot, 'state', 'team', 'demo');
    process.env.OMC_TEAM_LEADER_CWD = join(base, 'leader');
    expect(hostRoot).not.toBe(omcRoot);
    expect(getOmcRoot(worktree)).toBe(hostRoot);
  });

  it('keeps the normal resolution when the container flag is unset', () => {
    const omcRoot = join(base, 'omc');
    delete process.env.OMC_TEAM_IN_CONTAINER;
    process.env.OMC_TEAM_STATE_ROOT = join(omcRoot, 'state', 'team', 'demo');
    expect(getOmcRoot(join(base, 'worktree'))).not.toBe(omcRoot);
  });
});

function tempRepo(): string {
  const base = mkdtempSync(join(tmpdir(), '3937-repo-'));
  mkdirSync(join(base, '.omc'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: base });
  return base;
}

describe('state root split symmetric warning (issue #3937)', () => {
  let prevStateDir: string | undefined;
  let prevConfigDir: string | undefined;

  beforeEach(() => {
    prevStateDir = process.env.OMC_STATE_DIR;
    prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
    clearDualDirWarnings();
    clearWorktreeCache();
  });

  afterEach(() => {
    if (prevStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = prevStateDir;
    if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
    clearDualDirWarnings();
    clearWorktreeCache();
  });

  it('centralized branch does not warn when only centralized dir exists', () => {
    const repo = tempRepo();
    const central = mkdtempSync(join(tmpdir(), '3937-central-'));
    try {
      rmSync(join(repo, '.omc'), { recursive: true, force: true });
      process.env.OMC_STATE_DIR = central;
      clearWorktreeCache();
      const projectId = getProjectIdentifier(repo);
      mkdirSync(join(central, projectId), { recursive: true });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        clearDualDirWarnings();
        getOmcRoot(repo);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(central, { recursive: true, force: true });
    }
  });

  it('centralized branch warns when both dirs exist', () => {
    const repo = tempRepo();
    const central = mkdtempSync(join(tmpdir(), '3937-central-'));
    try {
      process.env.OMC_STATE_DIR = central;
      clearWorktreeCache();
      const projectId = getProjectIdentifier(repo);
      mkdirSync(join(central, projectId), { recursive: true });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        clearDualDirWarnings();
        getOmcRoot(repo);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Both legacy state dir'));
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Using centralized dir'));
      } finally {
        warn.mockRestore();
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(central, { recursive: true, force: true });
    }
  });

  it('legacy branch warns when centralized sibling exists and is discoverable via settings.json', () => {
    const repo = tempRepo();
    const central = mkdtempSync(join(tmpdir(), '3937-central-'));
    const cfg = mkdtempSync(join(tmpdir(), '3937-cfg-'));
    try {
      // Discoverable via settings.json env
      writeFileSync(join(cfg, 'settings.json'), JSON.stringify({ env: { OMC_STATE_DIR: central } }));
      process.env.CLAUDE_CONFIG_DIR = cfg;
      delete process.env.OMC_STATE_DIR;
      clearWorktreeCache();
      const projectId = getProjectIdentifier(repo);
      mkdirSync(join(central, projectId), { recursive: true });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        clearDualDirWarnings();
        const root = getOmcRoot(repo);
        expect(root).toBe(join(repo, '.omc'));
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Both legacy state dir'));
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Using legacy dir'));
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('settings.json env'));
      } finally {
        warn.mockRestore();
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(central, { recursive: true, force: true });
      rmSync(cfg, { recursive: true, force: true });
    }
  });

  it('legacy branch does not warn when centralized sibling exists but is not discoverable', () => {
    const repo = tempRepo();
    const central = mkdtempSync(join(tmpdir(), '3937-central-'));
    try {
      delete process.env.OMC_STATE_DIR;
      delete process.env.CLAUDE_CONFIG_DIR;
      // No settings.json anywhere — undiscoverable
      const cfgMaybe = join(tmpdir(), '3937-nocfg-' + Date.now());
      process.env.CLAUDE_CONFIG_DIR = cfgMaybe;
      clearWorktreeCache();
      const prev = process.env.OMC_STATE_DIR;
      process.env.OMC_STATE_DIR = central;
      clearWorktreeCache();
      const projectId = getProjectIdentifier(repo);
      if (prev === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = prev;
      clearWorktreeCache();
      mkdirSync(join(central, projectId), { recursive: true });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        clearDualDirWarnings();
        getOmcRoot(repo);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(central, { recursive: true, force: true });
    }
  });

  it('legacy branch does not warn when no sibling exists even though discovery succeeds', () => {
    const repo = tempRepo();
    const central = mkdtempSync(join(tmpdir(), '3937-central-'));
    const cfg = mkdtempSync(join(tmpdir(), '3937-cfg-'));
    try {
      writeFileSync(join(cfg, 'settings.json'), JSON.stringify({ env: { OMC_STATE_DIR: central } }));
      process.env.CLAUDE_CONFIG_DIR = cfg;
      delete process.env.OMC_STATE_DIR;
      clearWorktreeCache();
      // Do NOT create centralized sibling
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        clearDualDirWarnings();
        getOmcRoot(repo);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(central, { recursive: true, force: true });
      rmSync(cfg, { recursive: true, force: true });
    }
  });

  it('legacy warning is deduped per path pair', () => {
    const repo = tempRepo();
    const central = mkdtempSync(join(tmpdir(), '3937-central-'));
    const cfg = mkdtempSync(join(tmpdir(), '3937-cfg-'));
    try {
      writeFileSync(join(cfg, 'settings.json'), JSON.stringify({ env: { OMC_STATE_DIR: central } }));
      process.env.CLAUDE_CONFIG_DIR = cfg;
      delete process.env.OMC_STATE_DIR;
      clearWorktreeCache();
      const projectId = getProjectIdentifier(repo);
      mkdirSync(join(central, projectId), { recursive: true });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        clearDualDirWarnings();
        getOmcRoot(repo);
        getOmcRoot(repo);
        getOmcRoot(repo);
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(central, { recursive: true, force: true });
      rmSync(cfg, { recursive: true, force: true });
    }
  });

  it('does not change which root is chosen on either branch', () => {
    const repo = tempRepo();
    const central = mkdtempSync(join(tmpdir(), '3937-central-'));
    const cfg = mkdtempSync(join(tmpdir(), '3937-cfg-'));
    try {
      writeFileSync(join(cfg, 'settings.json'), JSON.stringify({ env: { OMC_STATE_DIR: central } }));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        // Centralized
        process.env.OMC_STATE_DIR = central;
        clearWorktreeCache();
        clearDualDirWarnings();
        const projectId = getProjectIdentifier(repo);
        mkdirSync(join(central, projectId), { recursive: true });
        expect(getOmcRoot(repo)).toBe(join(central, projectId));

        // Legacy — with discovery, still chooses legacy
        delete process.env.OMC_STATE_DIR;
        process.env.CLAUDE_CONFIG_DIR = cfg;
        clearWorktreeCache();
        clearDualDirWarnings();
        expect(getOmcRoot(repo)).toBe(join(repo, '.omc'));
      } finally {
        warn.mockRestore();
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(central, { recursive: true, force: true });
      rmSync(cfg, { recursive: true, force: true });
    }
  });
});
