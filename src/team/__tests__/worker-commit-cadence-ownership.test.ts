import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { readFile as readFileAsync, writeFile as writeFileAsync } from 'node:fs/promises';
import { tmpdir } from 'os';
import {
  installPostToolUseHook,
  installCommitCadence,
  uninstallCommitCadence,
} from '../worker-commit-cadence.js';

vi.mock('../git-worktree.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../git-worktree.js')>()),
  untrustedWorktreeGit: vi.fn(() => undefined),
}));

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  exec: vi.fn((_cmd: string, _opts: unknown, cb?: (err: null) => void) => {
    if (typeof cb === 'function') cb(null);
  }),
  execFile: vi.fn(),
  execSync: vi.fn(),
  execFileSync: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mkWorktree(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-cadence-test-'));
  // Minimal git init so hooks can reference .git internals
  mkdirSync(join(dir, '.git'), { recursive: true });
  return dir;
}

function readSettings(worktreePath: string): Record<string, unknown> {
  const p = join(worktreePath, '.claude', 'settings.local.json');
  return JSON.parse(readFileSync(p, 'utf-8')) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// 1. settings.json shape — must match Claude Code hook schema
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 8. Ownership is keyed by the normalized worktree path
// ---------------------------------------------------------------------------

describe('cadence ownership keyed by the normalized worktree path', () => {
  let worktreePath: string;

  const ctx = (serviceGeneration: number, attemptId: string, path: string) => ({
    teamName: 'cadence-alias', workerName: 'writer', worktreePath: path, agentType: 'claude' as const,
    enabled: true, serviceGeneration, attemptId,
  });

  beforeEach(() => {
    worktreePath = mkWorktree();
  });

  afterEach(() => {
    rmSync(worktreePath, { recursive: true, force: true });
  });

  it('rejects a stale generation that installs through a trailing-slash alias', async () => {
    await expect(installCommitCadence(ctx(7, '7:new', worktreePath))).resolves.toEqual({ method: 'hook' });
    await expect(installCommitCadence(ctx(6, '6:stale', `${worktreePath}/`))).resolves.toEqual({ method: 'none' });
  });

  it('does not let a stale generation remove the newer hook through a path alias', async () => {
    await installCommitCadence(ctx(7, '7:new', worktreePath));

    await uninstallCommitCadence(ctx(6, '6:stale', `${worktreePath}/`));

    const postToolUse = (readSettings(worktreePath).hooks as Record<string, unknown>)['PostToolUse'] as unknown[];
    expect(postToolUse).toHaveLength(1);
  });

  it('serializes an install and an uninstall that name the same worktree through an alias', async () => {
    await Promise.all([
      installCommitCadence(ctx(7, '7:new', worktreePath)),
      uninstallCommitCadence(ctx(7, '7:new', `${worktreePath}/`)),
    ]);

    const postToolUse = (readSettings(worktreePath).hooks as Record<string, unknown>)['PostToolUse'] as unknown[];
    expect(postToolUse).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 9. A stale uninstall cannot erase a newer install that lands during its read
// ---------------------------------------------------------------------------

describe('uninstallCommitCadence racing a newer install', () => {
  let worktreePath: string;

  beforeEach(() => {
    worktreePath = mkWorktree();
  });

  afterEach(() => {
    rmSync(worktreePath, { recursive: true, force: true });
  });

  it('keeps the newer generation hook and ownership when the stale uninstall read is still pending', async () => {
    const stale = {
      teamName: 'cadence-race', workerName: 'writer', worktreePath, agentType: 'claude' as const,
      enabled: true, serviceGeneration: 7, attemptId: '7:old',
    };
    await installCommitCadence(stale);

    let openGate!: () => void;
    const gate = new Promise<void>((open) => { openGate = open; });
    const gatedReadFile = (async (path: string, options: BufferEncoding) => {
      await gate;
      return readFileAsync(path, options);
    }) as typeof readFileAsync;

    const staleUninstall = uninstallCommitCadence(stale, { readFile: gatedReadFile, writeFile: writeFileAsync });
    const newer = installCommitCadence({ ...stale, serviceGeneration: 8, attemptId: '8:new' });
    // Keep the stale read pending while the newer install is already queued behind it.
    await new Promise((resolve) => setTimeout(resolve, 20));
    openGate();
    await Promise.all([staleUninstall, newer]);

    const postToolUse = (readSettings(worktreePath).hooks as Record<string, unknown>)['PostToolUse'] as unknown[];
    expect(postToolUse).toHaveLength(1);
    await expect(installCommitCadence({ ...stale, serviceGeneration: 6, attemptId: '6:older' }))
      .resolves.toEqual({ method: 'none' });
  });
});

// ---------------------------------------------------------------------------
// 10. A direct installPostToolUseHook waits behind an uninstall on the same worktree
// ---------------------------------------------------------------------------

describe('installPostToolUseHook serialized with uninstallCommitCadence', () => {
  let worktreePath: string;

  beforeEach(() => {
    worktreePath = mkWorktree();
  });

  afterEach(() => {
    rmSync(worktreePath, { recursive: true, force: true });
  });

  it('does not lose its hook when an uninstall reading the same settings resumes after it', async () => {
    await installPostToolUseHook(worktreePath, 'writer');

    let openGate!: () => void;
    const gate = new Promise<void>((open) => { openGate = open; });
    const gatedReadFile = (async (path: string, options: BufferEncoding) => {
      await gate;
      return readFileAsync(path, options);
    }) as typeof readFileAsync;

    const uninstall = uninstallCommitCadence(
      { teamName: 'cadence-direct', workerName: 'writer', worktreePath, agentType: 'claude', enabled: true },
      { readFile: gatedReadFile, writeFile: writeFileAsync },
    );
    const install = installPostToolUseHook(worktreePath, 'writer');
    // Without the queue, the direct install writes its hook while the uninstall is still reading.
    await new Promise((resolve) => setTimeout(resolve, 20));
    openGate();
    await Promise.all([uninstall, install]);

    const postToolUse = (readSettings(worktreePath).hooks as Record<string, unknown>)['PostToolUse'] as unknown[];
    expect(postToolUse).toHaveLength(1);
  });
});
