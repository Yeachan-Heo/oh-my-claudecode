// Unit tests for src/team/merge-orchestrator.ts
//
// All git invocations are mocked via vi.mock('node:child_process'). We never
// spawn a real git process — the orchestrator's behaviour is fully driven by
// the mocked exec*Sync surface.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { getOmcRoot } from '../../lib/worktree-paths.js';

// Worker directories in this file are fictitious (no .git, or a .git directory), so the real trust check would refuse them.
// A test sets `foreign` to make the check refuse the worker, as a worker whose .git names another repository.
const worktreeTrust = vi.hoisted(() => ({ foreign: undefined as string | undefined }));
vi.mock('../git-worktree.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../git-worktree.js')>()),
  untrustedWorktreeGit: () => worktreeTrust.foreign,
}));

// Only the commit the reflog test names is judged here; every other call keeps the real answer.
const undoneChange = vi.hoisted(() => ({ droppedCommit: undefined as string | undefined }));
vi.mock('../undone-change.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../undone-change.js')>();
  return {
    ...actual,
    // remerge(repoRoot, base, commit, onto): the commit's change is missing from the leader and edited in the worker.
    remerge: (...args: Parameters<typeof actual.remerge>) => (args[2] === undoneChange.droppedCommit ? 'altered' : actual.remerge(...args)),
    // movesLinesOf(repoRoot, commit, base, tip)
    movesLinesOf: (...args: Parameters<typeof actual.movesLinesOf>) => args[1] === undoneChange.droppedCommit || actual.movesLinesOf(...args),
  };
});

// ---------------------------------------------------------------------------
// Hoisted mock state (must be declared before vi.mock factories run).
// ---------------------------------------------------------------------------

interface GitCall {
  cmd: string;
  args: readonly string[];
  cwd?: string;
  options?: { cwd?: string; encoding?: string; stdio?: string; windowsHide?: boolean; input?: string; maxBuffer?: number };
}

const mocks = vi.hoisted(() => {
  const calls: GitCall[] = [];
  // Programmable behaviour for git invocations keyed by a string match.
  // Each handler returns: a string (stdout for success), or throws an Error
  // with optional .status and .stdout properties (mimicking child_process).
  const handlers: Array<{
    match: (args: readonly string[], cwd?: string) => boolean;
    handler: (args: readonly string[], cwd?: string, options?: GitCall['options']) =>
      | string
      | { stdout: string }
      | { throwStatus: number; stdout?: string; stderr?: string }
      | { throw: true; message?: string };
  }> = [];

  const reset = (): void => {
    calls.length = 0;
    handlers.length = 0;
  };

  return {
    calls,
    handlers,
    reset,
    execFileSync: vi.fn((cmd: string, args: readonly string[], opts?: { cwd?: string; encoding?: string; stdio?: string; windowsHide?: boolean }) => {
      calls.push({ cmd, args, cwd: opts?.cwd, options: opts });
      for (const h of handlers) {
        if (h.match(args, opts?.cwd)) {
          const r = h.handler(args, opts?.cwd, opts);
          if (typeof r === 'string') {
            // Return a Buffer when no encoding requested, else a string.
            return opts?.encoding ? r : Buffer.from(r);
          }
          if ('throwStatus' in r) {
            const err: NodeJS.ErrnoException & { status?: number; stdout?: string; stderr?: string } =
              new Error(`git ${args.join(' ')} exited ${r.throwStatus}`) as never;
            err.status = r.throwStatus;
            err.stdout = r.stdout ?? '';
            err.stderr = r.stderr ?? '';
            throw err;
          }
          if ('throw' in r) {
            throw new Error(r.message ?? `git ${args.join(' ')} failed`);
          }
          if ('stdout' in r) {
            return opts?.encoding ? r.stdout : Buffer.from(r.stdout);
          }
        }
      }
      // Unhandled — return empty.
      return opts?.encoding ? '' : Buffer.from('');
    }),
    exec: vi.fn(),
    execSync: vi.fn(),
    execFile: vi.fn(),
  };
});

// Holds the leader inbox write of a running transition, so a test can keep that transition in flight.
const leaderInboxHold = vi.hoisted(() => ({ gate: undefined as Promise<void> | undefined }));
vi.mock('../leader-inbox.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../leader-inbox.js')>();
  return {
    ...actual,
    appendToLeaderInbox: async (...args: Parameters<typeof actual.appendToLeaderInbox>) => {
      await leaderInboxHold.gate;
      return actual.appendToLeaderInbox(...args);
    },
  };
});

// Holds the event writes of a running transition, keyed by event type, so a test can look at the state while such a write is still pending.
const eventHold = vi.hoisted(() => ({ holds: new Map<string, () => Promise<void>>() }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    appendFile: async (...args: Parameters<typeof actual.appendFile>) => {
      const [path, data] = args;
      if (String(path).endsWith('orchestrator-events.jsonl')) {
        for (const [type, hold] of eventHold.holds) {
          if (String(data).includes(`"${type}"`)) await hold();
        }
      }
      return actual.appendFile(...args);
    },
  };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFileSync: mocks.execFileSync,
    exec: mocks.exec,
    execSync: mocks.execSync,
    execFile: mocks.execFile,
  };
});

// Re-mount the same mock for the unprefixed module name (some callers import
// 'child_process' rather than 'node:child_process'). Preserve `spawn` so
// transitive imports such as runtime-owner-client can load.
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFileSync: mocks.execFileSync,
    exec: mocks.exec,
    execSync: mocks.execSync,
    execFile: mocks.execFile,
  };
});

// ---------------------------------------------------------------------------
// Imports of the SUT (after mocks are installed).
// ---------------------------------------------------------------------------

import {
  startMergeOrchestrator,
  quiesceMergeOrchestrators,
  resumeMergeOrchestrators,
  recoverFromRestart,
  type OrchestratorConfig,
} from '../merge-orchestrator.js';
import { sanitizeName } from '../tmux-session.js';
import { atomicWriteJson } from '../fs-utils.js';
import { configureHarnessMergeAttributes, removeHarnessMergeAttributes } from '../merge-coordinator.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRepoRoot(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'merge-orchestrator-test-')));
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  delete process.env.OMC_STATE_DIR;
  return dir;
}

function omcPath(repoRoot: string, ...segments: string[]): string {
  return join(getOmcRoot(repoRoot), ...segments);
}

function defaultConfig(repoRoot: string): OrchestratorConfig {
  return {
    teamName: 'demo-team',
    repoRoot,
    leaderBranch: 'feat/integration',
    cwd: repoRoot,
    pollIntervalMs: 50,
    drainTimeoutMs: 500,
  };
}

function on(match: (args: readonly string[], cwd?: string) => boolean, handler: (args: readonly string[], cwd?: string, options?: GitCall['options']) => string | { throwStatus: number; stdout?: string } | { throw: true; message?: string } | { stdout: string }): void {
  mocks.handlers.push({ match, handler });
}

const leaderHeadSha = 'leader-head-sha';

function defaultHappyPath(_repoRoot: string, leaderBranch: string): void {
  let leaderTip = leaderHeadSha;
  // The merger is detached: its HEAD takes the merge commit, and the leader ref moves only through update-ref.
  let mergerHead = leaderHeadSha;
  const leaderHistory = new Set([leaderTip]);
  const leaderRef = `refs/heads/${leaderBranch}`;
  // git worktree add — succeeds.
  on(
    (args) => args[0] === 'worktree' && args[1] === 'add',
    () => '',
  );
  // git worktree list — return empty by default; caller can override before.
  on(
    (args) => args[0] === 'worktree' && args[1] === 'list',
    () => '',
  );
  // Return the leader tip before and after the mocked merge.
  on(
    (args) => args[0] === 'rev-parse' && args[1] === leaderRef,
    () => `${leaderTip}\n`,
  );
  on(
    (args) => args[0] === 'rev-parse' && args[1] === 'HEAD',
    (_args, cwd) => `${cwd?.endsWith('merger') ? mergerHead : leaderTip}\n`,
  );
  // git fetch — succeed silently.
  on(
    (args) => args[0] === 'fetch',
    () => '',
  );
  // git reset --hard — succeed.
  on(
    (args) => args[0] === 'reset' && args[1] === '--hard',
    () => '',
  );
  // git diff-index --quiet HEAD --
  on(
    (args) => args[0] === 'diff-index',
    () => '',
  );
  // git checkout in the merger detaches it at the leader tip.
  on(
    (args) => args[0] === 'checkout',
    (_args, cwd) => {
      if (cwd?.endsWith('merger')) mergerHead = leaderTip;
      return '';
    },
  );
  on(
    (args) => args[0] === 'symbolic-ref' && args[args.length - 1] === 'HEAD',
    (_args, cwd) => cwd?.includes('worktrees')
      ? `refs/heads/omc-team/demo-team/${basename(cwd)}\n` : leaderRef,
  );
  on(
    (args) => args[0] === 'merge' && args[1] === '--no-ff',
    (args) => {
      leaderHistory.add(args[args.length - 1]);
      mergerHead = `merged-${leaderHistory.size}-sha`;
      leaderHistory.add(mergerHead);
      return '';
    },
  );
  // advanceLeader moves the leader ref to the merge commit, compare-and-swap on the value it read.
  on(
    (args) => args[0] === 'update-ref' && args[3] === leaderRef,
    (args) => {
      if (args[5] !== leaderTip) return { throwStatus: 1 };
      leaderTip = args[4];
      return '';
    },
  );
  // Worker commits share the starting commit. Only a merge adds them to leader history.
  on(
    (args) => args[0] === 'merge-base' && args[1] === '--is-ancestor',
    (args) => {
      const [, , , ancestor, descendant] = args;
      if (ancestor === descendant || ancestor === leaderHeadSha) return '';
      if ((descendant === leaderRef || descendant === leaderTip) && leaderHistory.has(ancestor)) return '';
      return { throwStatus: 1 };
    },
  );
  // The branches forked at the starting commit, and the leader still has it.
  on(
    (args) => args[0] === 'merge-base' && args[1] === '--fork-point',
    () => `${leaderHeadSha}\n`,
  );
  // git merge-base
  on(
    (args) => args[0] === 'merge-base',
    () => 'merge-base-sha\n',
  );
}

let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousOmcStateDir: string | undefined;

beforeEach(() => {
  mocks.reset();
  on(
    (args) => args[0] === 'rev-parse' && args[1] === '--absolute-git-dir',
    (_args, cwd) => join(cwd ?? '', '.git'),
  );
  // No user merge in progress: git exits 1 for `rev-parse -q --verify MERGE_HEAD`.
  // Unhandled calls return empty output (success), which would make every merge refuse.
  on(
    (args) => args[0] === 'rev-parse' && args.includes('MERGE_HEAD'),
    () => ({ throwStatus: 1 }),
  );
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousOmcStateDir = process.env.OMC_STATE_DIR;
  process.env.OMC_RUNTIME_V2 = '1';
});

describe('Git process construction', () => {
  it('uses git argv with hidden-window options for merger worktree setup', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = defaultConfig(repoRoot);
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      const handle = await startMergeOrchestrator(cfg);
      await handle.drainAndStop();

      expect(mocks.calls).not.toHaveLength(0);
      for (const call of mocks.calls) {
        expect(call.cmd).toBe('git');
        expect(Array.isArray(call.args)).toBe(true);
        expect(call.options).toEqual(expect.objectContaining({ windowsHide: true }));
      }
      expect(mocks.calls).toContainEqual(expect.objectContaining({
        cmd: 'git',
        args: ['worktree', 'add', '--force', '--detach', expect.any(String), cfg.leaderBranch],
        cwd: repoRoot,
        options: expect.objectContaining({ stdio: 'pipe', windowsHide: true }),
      }));
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

afterEach(() => {
  delete process.env.OMC_RUNTIME_V2;
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previousOmcStateDir;
});

// ---------------------------------------------------------------------------
// M3: branch-name guard
// ---------------------------------------------------------------------------

describe('M3 leader-branch guard', () => {
  it('rejects "main"', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = { ...defaultConfig(repoRoot), leaderBranch: 'main' };
      await expect(startMergeOrchestrator(cfg)).rejects.toThrow(/main\/master/);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('rejects "MAIN" (case-insensitive)', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = { ...defaultConfig(repoRoot), leaderBranch: 'MAIN' };
      await expect(startMergeOrchestrator(cfg)).rejects.toThrow(/main\/master/);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('rejects "master"', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = { ...defaultConfig(repoRoot), leaderBranch: 'master' };
      await expect(startMergeOrchestrator(cfg)).rejects.toThrow(/main\/master/);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('rejects "refs/heads/main"', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = { ...defaultConfig(repoRoot), leaderBranch: 'refs/heads/main' };
      await expect(startMergeOrchestrator(cfg)).rejects.toThrow(/main\/master/);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('accepts a feature branch', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = defaultConfig(repoRoot);
      defaultHappyPath(repoRoot, cfg.leaderBranch);
      const handle = await startMergeOrchestrator(cfg);
      expect(handle.getState().workers).toEqual([]);
      await handle.drainAndStop();
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Branch-name flag-injection guard (validateBranchName)
// ---------------------------------------------------------------------------

describe('validateBranchName guard', () => {
  it('rejects leader branch name that looks like a flag (--upload-pack=...)', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = { ...defaultConfig(repoRoot), leaderBranch: '--upload-pack=evil' };
      await expect(startMergeOrchestrator(cfg)).rejects.toThrow(/Invalid branch name/);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('rejects leader branch name starting with -e/payload', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = { ...defaultConfig(repoRoot), leaderBranch: '-e/payload' };
      await expect(startMergeOrchestrator(cfg)).rejects.toThrow(/Invalid branch name/);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// M5: v2 gate
// ---------------------------------------------------------------------------

describe('M5 v2 gate', () => {
  it('allows unset OMC_RUNTIME_V2 because runtime v2 is default-on', async () => {
    delete process.env.OMC_RUNTIME_V2;
    const repoRoot = makeRepoRoot();
    try {
      const cfg = defaultConfig(repoRoot);
      defaultHappyPath(repoRoot, cfg.leaderBranch);
      const handle = await startMergeOrchestrator(cfg);
      await handle.drainAndStop();
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('throws when OMC_RUNTIME_V2=0', async () => {
    process.env.OMC_RUNTIME_V2 = '0';
    const repoRoot = makeRepoRoot();
    try {
      const cfg = defaultConfig(repoRoot);
      await expect(startMergeOrchestrator(cfg)).rejects.toThrow(/runtime v2/);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// SHA-change detection + merge driver
// ---------------------------------------------------------------------------

describe('refused worker warning', () => {
  it('warns again when a worker is refused after it was readable', async () => {
    const repoRoot = makeRepoRoot();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const cfg = defaultConfig(repoRoot);
      defaultHappyPath(repoRoot, cfg.leaderBranch);
      const handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');

      worktreeTrust.foreign = '/elsewhere/.git';
      await handle.pollOnce();
      await handle.pollOnce();
      expect(warn).toHaveBeenCalledTimes(1);

      worktreeTrust.foreign = undefined;
      await handle.pollOnce();
      worktreeTrust.foreign = '/elsewhere/.git';
      await handle.pollOnce();
      expect(warn).toHaveBeenCalledTimes(2);

      worktreeTrust.foreign = undefined;
      await handle.drainAndStop();
    } finally {
      worktreeTrust.foreign = undefined;
      warn.mockRestore();
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

describe('commit watcher + auto-merge', () => {
  it('detects a SHA change and triggers a merge', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = defaultConfig(repoRoot);
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      // The worker starts at the leader tip and then makes its own commit.
      const workerName = 'alice';
      const branchName = `omc-team/demo-team/${sanitizeName(workerName)}`;
      let revParseCount = 0;
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchName}`,
        () => {
          revParseCount += 1;
          return revParseCount === 1 ? `${leaderHeadSha}\n` : 'sha-B\n';
        },
      );
      // merge-tree returns clean (exit 0).
      on(
        (args) => args[0] === 'merge-tree',
        () => '',
      );

      const handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker(workerName);

      // Wait for the poller to observe the new SHA and attempt the merge.
      await vi.waitFor(() => {
        const mergeAttempts = mocks.calls.filter(
          (c) => c.cmd === 'git' && c.args[0] === 'merge' && c.args[1] === '--no-ff',
        );
        expect(mergeAttempts.map((call) => call.args.at(-1))).toEqual(['sha-B']);
      }, { timeout: 5000, interval: 20 });

      const mergeAttempts = mocks.calls.filter(
        (c) => c.cmd === 'git' && c.args[0] === 'merge' && c.args[1] === '--no-ff',
      );
      expect(mergeAttempts.map((call) => call.args.at(-1))).toEqual(['sha-B']);
      expect(mocks.calls).toContainEqual(expect.objectContaining({
        args: ['merge-tree', '--write-tree', leaderHeadSha, 'sha-B'],
      }));

      // Let two more poll cycles observe the branch before checking that no second merge fired.
      await vi.waitFor(() => {
        const calls = mocks.calls;
        const mergeIndex = calls.findIndex(
          (c) => c.cmd === 'git' && c.args[0] === 'merge' && c.args[1] === '--no-ff',
        );
        expect(mergeIndex).toBeGreaterThanOrEqual(0);
        const laterPolls = calls.slice(mergeIndex + 1).filter(
          (c) => c.cmd === 'git' && c.args[0] === 'rev-parse' && c.args[1] === `refs/heads/${branchName}`,
        );
        expect(laterPolls.length).toBeGreaterThanOrEqual(2);
      }, { timeout: 5000, interval: 20 });
      expect(
        mocks.calls.filter((c) => c.cmd === 'git' && c.args[0] === 'merge' && c.args[1] === '--no-ff'),
      ).toHaveLength(1);

      await handle.drainAndStop();
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('persists lastShas atomically after observing a change', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = defaultConfig(repoRoot);
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      const workerName = 'bob';
      const branchName = `omc-team/demo-team/${sanitizeName(workerName)}`;
      let revParseCount = 0;
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchName}`,
        () => {
          revParseCount += 1;
          return revParseCount === 1 ? `${leaderHeadSha}\n` : 'next-sha\n';
        },
      );
      on(
        (args) => args[0] === 'merge-tree',
        () => '',
      );

      const handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker(workerName);

      const persistedPath = omcPath(
        repoRoot,
        'state',
        'team',
        sanitizeName(cfg.teamName),
        'auto-merge-state.json',
      );
      await vi.waitFor(() => {
        expect(existsSync(persistedPath)).toBe(true);
        const persisted = JSON.parse(readFileSync(persistedPath, 'utf-8')) as {
          lastShas: Record<string, string>;
        };
        expect(persisted.lastShas[workerName]).toBe('next-sha');
      }, { timeout: 5000, interval: 20 });

      expect(existsSync(persistedPath)).toBe(true);
      const parsed = JSON.parse(readFileSync(persistedPath, 'utf-8')) as {
        lastShas: Record<string, string>;
      };
      expect(parsed.lastShas[workerName]).toMatch(/sha/);

      await handle.drainAndStop();
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('handles multiple workers independently', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = defaultConfig(repoRoot);
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      const branchA = `omc-team/demo-team/${sanitizeName('alice')}`;
      const branchB = `omc-team/demo-team/${sanitizeName('bob')}`;
      let aCount = 0;
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchA}`,
        () => {
          aCount += 1;
          return aCount === 1 ? `${leaderHeadSha}\n` : 'a-sha-1\n';
        },
      );
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchB}`,
        () => {
          // Bob never advances — stays at the same sha.
          return `${leaderHeadSha}\n`;
        },
      );
      on(
        (args) => args[0] === 'merge-tree',
        () => '',
      );

      const handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');
      await handle.registerWorker('bob');

      // Wait until Alice's change is merged; Bob never advances.
      await vi.waitFor(() => {
        const aliceMerges = mocks.calls.filter(
          (c) => c.cmd === 'git' && c.args[0] === 'merge' && c.args[1] === '--no-ff' && c.args.some((a) => a.includes('alice')),
        );
        expect(aliceMerges.length).toBeGreaterThanOrEqual(1);
      }, { timeout: 5000, interval: 20 });

      // Wait until Bob's own poll after Alice's merge has read Bob's branch and finished its worker pass.
      await vi.waitFor(() => {
        const calls = mocks.calls.filter((c) => c.cmd === 'git');
        const aliceMergeIndex = calls.findIndex(
          (c) => c.args[0] === 'merge' && c.args[1] === '--no-ff' && c.args.some((a) => a.includes('alice')),
        );
        expect(aliceMergeIndex).toBeGreaterThanOrEqual(0);
        const afterAlice = calls.slice(aliceMergeIndex + 1);
        const bobPollStart = afterAlice.findIndex(
          (c) => c.args[0] === 'rev-parse' && c.args[1] === '--git-common-dir',
        );
        expect(bobPollStart).toBeGreaterThanOrEqual(0);
        const bobBranchRead = afterAlice.findIndex(
          (c, i) => i > bobPollStart && c.args[0] === 'rev-parse' && c.args[1] === `refs/heads/${branchB}`,
        );
        expect(bobBranchRead).toBeGreaterThan(bobPollStart);
        expect(
          afterAlice.findIndex(
            (c, i) => i > bobBranchRead && c.args[0] === 'rev-parse' && c.args[1] === '--git-common-dir',
          ),
        ).toBeGreaterThan(bobBranchRead);
      }, { timeout: 5000, interval: 20 });

      const mergeAttempts = mocks.calls.filter(
        (c) => c.cmd === 'git' && c.args[0] === 'merge' && c.args[1] === '--no-ff',
      );
      // Alice's branch changed → at least one merge attempt; Bob never advanced.
      expect(mergeAttempts.length).toBeGreaterThanOrEqual(1);
      // Make sure bob never triggered a merge (only alice's branch was the merge arg).
      const aliceMerges = mergeAttempts.filter((c) => c.args.some((a) => a.includes('alice')));
      const bobMerges = mergeAttempts.filter((c) => c.args.some((a) => a.includes('bob')));
      expect(aliceMerges.length).toBeGreaterThanOrEqual(1);
      expect(bobMerges.length).toBe(0);

      await handle.drainAndStop();
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('runs preflight reset before each merge', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = { ...defaultConfig(repoRoot), pollIntervalMs: 10000 };
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      const branchName = `omc-team/demo-team/${sanitizeName('alice')}`;
      let count = 0;
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchName}`,
        () => {
          count += 1;
          return count === 1 ? `${leaderHeadSha}\n` : 'sha-B\n';
        },
      );
      on(
        (args) => args[0] === 'merge-tree',
        () => '',
      );

      const handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');

      await handle.pollOnce();

      const resetCalls = mocks.calls.filter(
        (c) => c.cmd === 'git' && c.args[0] === 'reset' && c.args[1] === '--hard',
      );
      expect(resetCalls.length).toBeGreaterThanOrEqual(1);

      await handle.drainAndStop();
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('serialises concurrent merges via the mutex', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = { ...defaultConfig(repoRoot), pollIntervalMs: 10000, drainTimeoutMs: 5000 };
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      const branchA = `omc-team/demo-team/${sanitizeName('alice')}`;
      const branchB = `omc-team/demo-team/${sanitizeName('bob')}`;
      let aCount = 0;
      let bCount = 0;
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchA}`,
        () => {
          aCount += 1;
          return aCount === 1 ? `${leaderHeadSha}\n` : 'a-1\n';
        },
      );
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchB}`,
        () => {
          bCount += 1;
          return bCount === 1 ? `${leaderHeadSha}\n` : 'b-1\n';
        },
      );
      on(
        (args) => args[0] === 'merge-tree',
        () => '',
      );

      const handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');
      await handle.registerWorker('bob');

      // Two concurrent drains enter processWorker for both workers; the mutex must run each merge sequence whole.
      const drains = [handle.drainAndStop(), handle.drainAndStop()];
      await vi.waitFor(() => {
        const merges = mocks.calls.filter(
          (c) => c.cmd === 'git' && c.args[0] === 'merge' && c.args[1] === '--no-ff',
        );
        expect(merges.some((c) => c.args.some((a) => a.includes('alice')))).toBe(true);
        expect(merges.some((c) => c.args.some((a) => a.includes('bob')))).toBe(true);
      }, { timeout: 5000, interval: 20 });
      expect(await Promise.all(drains)).toEqual([{ unmerged: [] }, { unmerged: [] }]);

      const calls = mocks.calls.filter((c) => c.cmd === 'git');
      const isReset = (c: GitCall): boolean => c.args[0] === 'reset' && c.args[1] === '--hard';
      const isMerge = (c: GitCall): boolean => c.args[0] === 'merge' && c.args[1] === '--no-ff';
      const milestones = calls
        .map((c, index) => ({ c, index }))
        .filter(({ c }) => isReset(c) || isMerge(c));
      expect(milestones.map(({ c }) => (isReset(c) ? 'reset' : 'merge'))).toEqual([
        'reset', 'merge', 'reset', 'merge',
      ]);
      const merges = calls.filter(isMerge);
      expect(merges).toHaveLength(2);
      for (let i = 0; i < milestones.length; i += 2) {
        const reset = milestones[i];
        const merge = milestones[i + 1];
        expect(reset.index).toBeLessThan(merge.index);
        const sequence = calls.slice(reset.index + 1, merge.index + 1);
        const workerSha = merge.c.args.at(-1);
        const mergeBase = String(merge.c.args[3]).split(' into ').pop();
        expect(reset.c.args[2]).toBe(mergeBase);
        expect(sequence.some((c) => c.args[0] === 'merge-tree' && c.args.at(-1) === workerSha)).toBe(true);
        expect(sequence.some((c) => c.args[0] === 'checkout')).toBe(true);
        expect(sequence.filter(isMerge)).toHaveLength(1);
      }
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('records merge_conflict event when checkMergeConflicts reports conflicts', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = defaultConfig(repoRoot);
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      const branchName = `omc-team/demo-team/${sanitizeName('alice')}`;
      let count = 0;
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchName}`,
        () => {
          count += 1;
          return count === 1 ? `${leaderHeadSha}\n` : 'new\n';
        },
      );
      // merge-tree returns conflict (exit 1 with stdout listing CONFLICT).
      on(
        (args) => args[0] === 'merge-tree',
        () => ({
          throwStatus: 1,
          stdout: 'CONFLICT (content): Merge conflict in foo.ts\nfoo\n',
        }),
      );

      const handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');

      const eventLog = omcPath(
        repoRoot,
        'state',
        'team',
        sanitizeName(cfg.teamName),
        'orchestrator-events.jsonl',
      );
      // Wait for the event itself, not a fixed delay.
      await vi.waitFor(() => {
        expect(existsSync(eventLog)).toBe(true);
        const types = readFileSync(eventLog, 'utf-8')
          .trim()
          .split('\n')
          .map((l) => (JSON.parse(l) as { type: string }).type);
        expect(types).toContain('merge_conflict');
      }, { timeout: 5000, interval: 20 });
      expect(existsSync(eventLog)).toBe(true);
      const lines = readFileSync(eventLog, 'utf-8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { type: string });
      expect(lines.some((e) => e.type === 'merge_conflict')).toBe(true);

      // No actual merge should have been invoked when conflicts are detected
      // pre-flight.
      const merges = mocks.calls.filter(
        (c) => c.cmd === 'git' && c.args[0] === 'merge' && c.args[1] === '--no-ff',
      );
      expect(merges.length).toBe(0);

      await handle.drainAndStop();
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('backs off polling for chronically-failing workers', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = defaultConfig(repoRoot);
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      const branchName = `omc-team/demo-team/${sanitizeName('alice')}`;
      let count = 0;
      // Throw on every rev-parse for the worker branch.
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchName}`,
        () => {
          count += 1;
          return { throw: true, message: 'rev-parse failed' };
        },
      );

      const handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');

      await new Promise((r) => setTimeout(r, 400));

      // Backoff means count grows sub-linearly with poll ticks.
      // We can't assert exact counts (timer jitter), but we can assert that
      // the poller did NOT call rev-parse on every single tick.
      // pollIntervalMs=50 → ~8 ticks in 400ms. With backoff after a few
      // failures, count should be << 8.
      expect(count).toBeGreaterThanOrEqual(1);
      expect(count).toBeLessThanOrEqual(8);

      await handle.drainAndStop();
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// M1: existing-rebase short-circuit
// ---------------------------------------------------------------------------

describe('M1 existing-rebase short-circuit', () => {
  it('skips rebase fan-out when .git/rebase-merge exists in the other worker worktree', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = { ...defaultConfig(repoRoot), pollIntervalMs: 10000 };
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      // Create a fake worktree dir with .git/rebase-merge for "bob".
      const bobWtPath = omcPath(
        repoRoot,
        'team',
        sanitizeName(cfg.teamName),
        'worktrees',
        sanitizeName('bob'),
      );
      mkdirSync(join(bobWtPath, '.git', 'rebase-merge'), { recursive: true });

      const branchA = `omc-team/demo-team/${sanitizeName('alice')}`;
      const branchB = `omc-team/demo-team/${sanitizeName('bob')}`;
      let aCount = 0;
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchA}`,
        () => {
          aCount += 1;
          return aCount === 1 ? `${leaderHeadSha}\n` : 'a-1\n';
        },
      );
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchB}`,
        () => `${leaderHeadSha}\n`,
      );
      on(
        (args) => args[0] === 'merge-tree',
        () => '',
      );

      const handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');
      await handle.registerWorker('bob');

      await handle.pollOnce();

      // No `git rebase` should have been invoked in bob's worktree.
      const rebaseCalls = mocks.calls.filter(
        (c) => c.cmd === 'git' && c.args[0] === 'rebase' && c.cwd === bobWtPath,
      );
      expect(rebaseCalls.length).toBe(0);

      // The skip event should be in the orchestrator event log.
      const eventLog = omcPath(
        repoRoot,
        'state',
        'team',
        sanitizeName(cfg.teamName),
        'orchestrator-events.jsonl',
      );
      const lines = existsSync(eventLog)
        ? readFileSync(eventLog, 'utf-8')
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l) as { type: string; worker?: string; reason?: string })
        : [];
      expect(
        lines.some(
          (e) =>
            e.type === 'rebase_skipped_in_progress' &&
            e.worker === 'bob' &&
            e.reason === 'rebase-already-in-progress',
        ),
      ).toBe(true);

      await handle.drainAndStop();
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

describe('rebase conflict report', () => {
  it('lists every unmerged path, including modify/delete conflicts', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = defaultConfig(repoRoot);
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      const bobWtPath = omcPath(
        repoRoot,
        'team',
        sanitizeName(cfg.teamName),
        'worktrees',
        sanitizeName('bob'),
      );
      const branchA = `omc-team/demo-team/${sanitizeName('alice')}`;
      const branchB = `omc-team/demo-team/${sanitizeName('bob')}`;
      let aCount = 0;
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchA}`,
        () => {
          aCount += 1;
          return aCount === 1 ? `${leaderHeadSha}\n` : 'a-1\n';
        },
      );
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchB}`,
        () => `${leaderHeadSha}\n`,
      );
      on((args) => args[0] === 'merge-tree', () => '');
      // A conflicting rebase leaves its state directory behind; fan-out only reports a conflict when it exists.
      on(
        (args, cwd) => args[0] === 'rebase' && cwd === bobWtPath,
        () => {
          mkdirSync(join(bobWtPath, '.git', 'rebase-merge'), { recursive: true });
          return { throwStatus: 1 };
        },
      );
      on(
        (args, cwd) => args[0] === 'status' && cwd === bobWtPath,
        () => [
          'UU src/both-edited.ts',
          'UD src/deleted-upstream.ts',
          'DU src/deleted-by-worker.ts',
          'AU src/added-here.ts',
          'UA src/added-upstream.ts',
          'M  src/clean-staged.ts',
          '',
        ].join('\n'),
      );

      const handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');
      await handle.registerWorker('bob');

      const eventLog = omcPath(
        repoRoot,
        'state',
        'team',
        sanitizeName(cfg.teamName),
        'orchestrator-events.jsonl',
      );
      // Wait for bob's rebase_conflict itself, not a fixed delay: the fan-out runs after alice's merge.
      await vi.waitFor(() => {
        const found = readFileSync(eventLog, 'utf-8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { type: string; worker?: string });
        expect(found.some((e) => e.type === 'rebase_conflict' && e.worker === 'bob')).toBe(true);
      }, { timeout: 5000, interval: 20 });
      await handle.drainAndStop();

      const conflict = readFileSync(eventLog, 'utf-8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { type: string; worker?: string; data?: { conflictingFiles?: string[] } })
        .find((e) => e.type === 'rebase_conflict' && e.worker === 'bob');
      expect(conflict?.data?.conflictingFiles).toEqual([
        'src/both-edited.ts',
        'src/deleted-upstream.ts',
        'src/deleted-by-worker.ts',
        'src/added-here.ts',
        'src/added-upstream.ts',
      ]);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// M4: dirty-tree audit on rebase resolution
// ---------------------------------------------------------------------------

describe('M4 dirty-tree audit', () => {
  it('appends an audit message when worker worktree is dirty after rebase resolution', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = defaultConfig(repoRoot);
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      // Pre-stage: bob's worktree exists and we'll simulate a rebase that
      // conflicts (rebase command throws), then we remove .git/rebase-merge to
      // simulate the worker resolving it. The status mock returns dirty files.
      const bobWtPath = omcPath(
        repoRoot,
        'team',
        sanitizeName(cfg.teamName),
        'worktrees',
        sanitizeName('bob'),
      );
      mkdirSync(bobWtPath, { recursive: true });

      const branchA = `omc-team/demo-team/${sanitizeName('alice')}`;
      const branchB = `omc-team/demo-team/${sanitizeName('bob')}`;
      let aCount = 0;
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchA}`,
        () => {
          aCount += 1;
          return aCount === 1 ? `${leaderHeadSha}\n` : 'a-1\n';
        },
      );
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchB}`,
        () => `${leaderHeadSha}\n`,
      );
      on(
        (args) => args[0] === 'merge-tree',
        () => '',
      );

      // git rebase in bob's worktree: throw to simulate conflict.
      // Side-effect: drop a fake .git/rebase-merge dir to simulate rebase state.
      on(
        (args, cwd) =>
          args[0] === 'rebase' &&
          args[1] === cfg.leaderBranch &&
          cwd === bobWtPath,
        () => {
          mkdirSync(join(bobWtPath, '.git', 'rebase-merge'), { recursive: true });
          return { throw: true, message: 'rebase conflict' };
        },
      );
      // git status --porcelain in bob's worktree:
      //   First call (after rebase failure) → return UU lines.
      //   Subsequent calls (after resolution) → return dirty (M-modified) files.
      let statusCount = 0;
      on(
        (args, cwd) =>
          args[0] === 'status' && args[1] === '--porcelain' && cwd === bobWtPath,
        () => {
          statusCount += 1;
          if (statusCount === 1) {
            return 'UU foo.ts\n';
          }
          return ' M scratch.txt\n M extra.md\n';
        },
      );

      const handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');
      await handle.registerWorker('bob');

      // Wait for the merge + rebase fan-out to record the conflict before resolving it.
      const eventLog = omcPath(
        repoRoot,
        'state',
        'team',
        sanitizeName(cfg.teamName),
        'orchestrator-events.jsonl',
      );
      await vi.waitFor(() => {
        expect(existsSync(eventLog)).toBe(true);
        const events = readFileSync(eventLog, 'utf-8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { type: string; worker?: string });
        expect(events.some((e) => e.type === 'rebase_conflict' && e.worker === 'bob')).toBe(true);
      }, { timeout: 5000, interval: 20 });

      // Now simulate bob resolving the rebase by removing .git/rebase-merge.
      rmSync(join(bobWtPath, '.git', 'rebase-merge'), { recursive: true, force: true });

      // Inbox should contain the audit message once the resolution watcher detects it.
      const inboxPath = omcPath(
        repoRoot,
        'state',
        'team',
        cfg.teamName,
        'workers',
        'bob',
        'inbox.md',
      );
      await vi.waitFor(() => {
        expect(existsSync(inboxPath)).toBe(true);
        expect(readFileSync(inboxPath, 'utf-8')).toContain('Auto-commit audit');
      }, { timeout: 5000, interval: 20 });
      expect(existsSync(inboxPath)).toBe(true);
      const inboxContent = readFileSync(inboxPath, 'utf-8');
      expect(inboxContent).toContain('Auto-commit audit');
      expect(inboxContent.indexOf('### Rebase resolved')).toBeGreaterThan(-1);
      expect(inboxContent.indexOf('### Rebase resolved')).toBeLessThan(inboxContent.indexOf('Auto-commit audit'));
      expect(inboxContent).toMatch(/scratch\.txt|extra\.md/);

      await handle.drainAndStop();
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// recoverFromRestart (M6)
// ---------------------------------------------------------------------------

describe('M6 recoverFromRestart', () => {
  it('loads persisted SHA state and reports orphaned rebases', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = defaultConfig(repoRoot);

      // Seed persisted state.
      const persistedPath = omcPath(
        repoRoot,
        'state',
        'team',
        sanitizeName(cfg.teamName),
        'auto-merge-state.json',
      );
      mkdirSync(omcPath(repoRoot, 'state', 'team', sanitizeName(cfg.teamName)), {
        recursive: true,
      });
      atomicWriteJson(persistedPath, { lastShas: { alice: 'sha-1', bob: 'sha-2' } });

      // Seed worktrees.json metadata.
      const worktreesMetaPath = omcPath(
        repoRoot,
        'state',
        'team',
        sanitizeName(cfg.teamName),
        'worktrees.json',
      );
      const aliceWtPath = omcPath(
        repoRoot,
        'team',
        sanitizeName(cfg.teamName),
        'worktrees',
        'alice',
      );
      const bobWtPath = omcPath(
        repoRoot,
        'team',
        sanitizeName(cfg.teamName),
        'worktrees',
        'bob',
      );
      mkdirSync(aliceWtPath, { recursive: true });
      mkdirSync(bobWtPath, { recursive: true });
      // Bob is mid-rebase.
      mkdirSync(join(bobWtPath, '.git', 'rebase-merge'), { recursive: true });

      atomicWriteJson(worktreesMetaPath, [
        {
          path: aliceWtPath,
          branch: 'omc-team/demo-team/alice',
          workerName: 'alice',
          teamName: cfg.teamName,
          createdAt: new Date().toISOString(),
        },
        {
          path: bobWtPath,
          branch: 'omc-team/demo-team/bob',
          workerName: 'bob',
          teamName: cfg.teamName,
          createdAt: new Date().toISOString(),
        },
      ]);

      const result = await recoverFromRestart(cfg);
      expect(result.persistedShasLoaded).toBe(2);
      expect(result.orphanedRebases).toEqual(['bob']);

      // Bob should have received the recovery message.
      const bobInbox = omcPath(
        repoRoot,
        'state',
        'team',
        cfg.teamName,
        'workers',
        'bob',
        'inbox.md',
      );
      expect(existsSync(bobInbox)).toBe(true);
      const content = readFileSync(bobInbox, 'utf-8');
      expect(content).toContain('Runtime restart recovery');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// drainAndStop
// ---------------------------------------------------------------------------

describe('drainAndStop', () => {
  it('returns no unmerged when all workers are up to date', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = defaultConfig(repoRoot);
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      const handle = await startMergeOrchestrator(cfg);
      const result = await handle.drainAndStop();
      expect(result.unmerged).toEqual([]);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('audits unmerged workers when the drain timeout fires', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = { ...defaultConfig(repoRoot), drainTimeoutMs: 50 };
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      const branchName = `omc-team/demo-team/${sanitizeName('alice')}`;
      // Alice has a SHA change on first poll, but the merge will conflict.
      let count = 0;
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchName}`,
        () => {
          count += 1;
          return count === 1 ? `${leaderHeadSha}\n` : 'new\n';
        },
      );
      on(
        (args) => args[0] === 'merge-tree',
        () => ({
          throwStatus: 1,
          stdout: 'CONFLICT (content): Merge conflict in foo.ts\n',
        }),
      );

      const handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');

      // Wait for the watcher to observe the SHA change and record the merge conflict.
      const eventLog = omcPath(
        repoRoot,
        'state',
        'team',
        sanitizeName(cfg.teamName),
        'orchestrator-events.jsonl',
      );
      await vi.waitFor(() => {
        expect(existsSync(eventLog)).toBe(true);
        const events = readFileSync(eventLog, 'utf-8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { type: string; worker?: string });
        expect(events.some((e) => e.type === 'merge_conflict' && e.worker === 'alice')).toBe(true);
      }, { timeout: 5000, interval: 20 });

      const result = await handle.drainAndStop();
      // Alice's lastObservedSha differs from lastMergedSha (merge conflict),
      // so she's reported as unmerged.
      expect(result.unmerged.length).toBeGreaterThanOrEqual(1);
      expect(result.unmerged[0].workerName).toBe('alice');

      // Teardown audit row should have been written.
      const auditPath = omcPath(
        repoRoot,
        'state',
        'team',
        sanitizeName(cfg.teamName),
        'teardown-audit.jsonl',
      );
      expect(existsSync(auditPath)).toBe(true);
      const auditContent = readFileSync(auditPath, 'utf-8');
      expect(auditContent).toContain('"type":"unmerged_at_shutdown"');
      expect(auditContent).toContain('"worker":"alice"');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// registerWorker / unregisterWorker
// ---------------------------------------------------------------------------

describe('worker registration', () => {
  it('seeds lastSha from current HEAD on register', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = defaultConfig(repoRoot);
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      const branchName = `omc-team/demo-team/${sanitizeName('alice')}`;
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchName}`,
        () => 'seeded-sha\n',
      );

      const handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');
      const state = handle.getState();
      expect(state.workers).toContain('alice');
      expect(state.lastShas['alice']).toBe('seeded-sha');

      await handle.drainAndStop();
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('is idempotent — registering twice is a no-op', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = defaultConfig(repoRoot);
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      on(
        (args) => args[0] === 'rev-parse' && args[1].startsWith('refs/heads/omc-team'),
        () => `${leaderHeadSha}\n`,
      );

      const handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');
      await handle.registerWorker('alice');
      expect(handle.getState().workers.length).toBe(1);

      await handle.drainAndStop();
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('unregisterWorker removes from state', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = defaultConfig(repoRoot);
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      on(
        (args) => args[0] === 'rev-parse' && args[1].startsWith('refs/heads/omc-team'),
        () => `${leaderHeadSha}\n`,
      );

      const handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');
      await handle.unregisterWorker('alice');
      expect(handle.getState().workers).toEqual([]);

      await handle.drainAndStop();
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// FIX 5: drain race — fan-out is suppressed once `stopped` is set
// ---------------------------------------------------------------------------

describe('quiesce', () => {
  const branchA = `omc-team/demo-team/${sanitizeName('alice')}`;
  const branchB = `omc-team/demo-team/${sanitizeName('bob')}`;

  /** Alice's new commit conflicts with the leader, so her transition ends in the leader inbox write. Bob has a new commit that merges cleanly. */
  function aliceConflictsBobMerges(): void {
    let aCount = 0;
    let bCount = 0;
    on(
      (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchA}`,
      () => {
        aCount += 1;
        return aCount === 1 ? `${leaderHeadSha}\n` : 'a-1\n';
      },
    );
    on(
      (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchB}`,
      () => {
        bCount += 1;
        return bCount === 1 ? `${leaderHeadSha}\n` : 'b-1\n';
      },
    );
    on(
      (args) => args[0] === 'merge-tree' && args.at(-1) === 'a-1',
      () => ({ throwStatus: 1, stdout: 'CONFLICT (content): Merge conflict in foo.ts\nfoo\n' }),
    );
    on(
      (args) => args[0] === 'merge-tree',
      () => '',
    );
  }

  function mergesOf(branch: string): GitCall[] {
    return mocks.calls.filter((c) => c.cmd === 'git' && c.args[0] === 'merge' && c.args[1] === '--no-ff' && c.args.some((a) => a.includes(branch)));
  }

  /** Holds the leader inbox writes from now on. Returns the function that lets the held and the later writes through. */
  function holdLeaderInbox(): () => void {
    let open: () => void = () => undefined;
    leaderInboxHold.gate = new Promise<void>((resolve) => {
      open = () => resolve();
    });
    return () => {
      leaderInboxHold.gate = undefined;
      open();
    };
  }

  /** Alice's merge is clean and bob is behind the leader, so bob's worktree is rebased after alice's merge. */
  function aliceMergesBobRebases(bobWtPath: string): void {
    let aCount = 0;
    on(
      (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchA}`,
      () => {
        aCount += 1;
        return aCount === 1 ? `${leaderHeadSha}\n` : 'a-1\n';
      },
    );
    on(
      (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchB}`,
      () => `${leaderHeadSha}\n`,
    );
    on((args) => args[0] === 'merge-tree', () => '');
    on((args, cwd) => args[0] === 'rebase' && cwd === bobWtPath, () => '');
  }

  function rebasesIn(worktreePath: string): GitCall[] {
    return mocks.calls.filter((c) => c.cmd === 'git' && c.args[0] === 'rebase' && c.cwd === worktreePath);
  }

  function eventTypes(repoRoot: string): string[] {
    const eventLog = omcPath(repoRoot, 'state', 'team', sanitizeName('demo-team'), 'orchestrator-events.jsonl');
    if (!existsSync(eventLog)) return [];
    return readFileSync(eventLog, 'utf-8').trim().split('\n').map((l) => (JSON.parse(l) as { type: string }).type);
  }

  it('waits for the running transition to end and starts no other one', async () => {
    const repoRoot = makeRepoRoot();
    let handle: Awaited<ReturnType<typeof startMergeOrchestrator>> | undefined;
    let release: () => void = () => undefined;
    try {
      const cfg = { ...defaultConfig(repoRoot), pollIntervalMs: 10000 };
      defaultHappyPath(repoRoot, cfg.leaderBranch);
      aliceConflictsBobMerges();
      handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');
      await handle.registerWorker('bob');

      // Alice's poll cycle is in flight; it reaches the leader inbox write and stays there.
      release = holdLeaderInbox();
      const poll = handle.pollOnce();
      await vi.waitFor(() => {
        expect(mocks.calls.some((c) => c.args[0] === 'merge-tree' && c.args.at(-1) === 'a-1')).toBe(true);
      }, { timeout: 5000, interval: 20 });

      let quiesced: boolean | undefined;
      const quiescing = quiesceMergeOrchestrators(5000).then((ok) => {
        quiesced = ok;
        return ok;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(quiesced).toBeUndefined();

      release();
      await expect(quiescing).resolves.toBe(true);
      await poll;

      // The leader inbox write finished and the conflict was logged: the transition ended whole.
      expect(eventTypes(repoRoot)).toContain('merge_conflict');
      // Bob's transition in the same poll cycle was not started.
      expect(mergesOf('bob')).toHaveLength(0);
    } finally {
      release();
      await handle?.drainAndStop();
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('returns false at its bound while a transition is still running', async () => {
    const repoRoot = makeRepoRoot();
    let handle: Awaited<ReturnType<typeof startMergeOrchestrator>> | undefined;
    let release: () => void = () => undefined;
    try {
      const cfg = { ...defaultConfig(repoRoot), pollIntervalMs: 10000 };
      defaultHappyPath(repoRoot, cfg.leaderBranch);
      aliceConflictsBobMerges();
      handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');
      await handle.registerWorker('bob');
      release = holdLeaderInbox();
      const poll = handle.pollOnce();
      await vi.waitFor(() => {
        expect(mocks.calls.some((c) => c.args[0] === 'merge-tree' && c.args.at(-1) === 'a-1')).toBe(true);
      }, { timeout: 5000, interval: 20 });

      // The gate stays closed, so the running transition cannot end: only the bound can return.
      await expect(quiesceMergeOrchestrators(50)).resolves.toBe(false);
      expect(eventTypes(repoRoot)).not.toContain('merge_conflict');

      release();
      await poll;
    } finally {
      release();
      await handle?.drainAndStop();
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('merges again in the same process once it is resumed, driven by the poll clock alone', async () => {
    const repoRoot = makeRepoRoot();
    let handle: Awaited<ReturnType<typeof startMergeOrchestrator>> | undefined;
    try {
      const cfg = defaultConfig(repoRoot);
      defaultHappyPath(repoRoot, cfg.leaderBranch);
      let bobCommitted = false;
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchA}`,
        () => `${leaderHeadSha}\n`,
      );
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchB}`,
        () => (bobCommitted ? 'b-1\n' : `${leaderHeadSha}\n`),
      );
      on((args) => args[0] === 'merge-tree', () => '');
      let oursDriver: string | undefined;
      on(
        (args) => args[0] === 'config' && args[1] === '--local' && args[2] === 'merge.ours.driver' && args.length === 4,
        (args) => {
          oursDriver = args[3];
          return '';
        },
      );
      on(
        (args) => args[0] === 'config' && args[1] === '--local' && args[2] === '--get',
        () => (oursDriver === undefined ? { throw: true, message: 'git config exited 1' } : `${oursDriver}\n`),
      );
      on(
        (args) => args[0] === 'config' && args[1] === '--local' && args[2] === '--unset',
        () => {
          oursDriver = undefined;
          return '';
        },
      );
      handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');
      await handle.registerWorker('bob');

      expect(await quiesceMergeOrchestrators(5000)).toBe(true);
      resumeMergeOrchestrators();
      bobCommitted = true;

      // No pollOnce call here: only the restarted poll clock can merge bob and set the harness attributes again.
      await vi.waitFor(() => {
        expect(oursDriver).toBe('true');
        expect(mergesOf('bob')).toHaveLength(1);
      }, { timeout: 5000, interval: 20 });
    } finally {
      await handle?.drainAndStop();
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('releases the harness merge attributes it holds when it quiesces', async () => {
    const repoRoot = makeRepoRoot();
    let handle: Awaited<ReturnType<typeof startMergeOrchestrator>> | undefined;
    try {
      const cfg = { ...defaultConfig(repoRoot), pollIntervalMs: 10000 };
      defaultHappyPath(repoRoot, cfg.leaderBranch);
      let oursDriver: string | undefined;
      on(
        (args) => args[0] === 'config' && args[1] === '--local' && args[2] === 'merge.ours.driver' && args.length === 4,
        (args) => {
          oursDriver = args[3];
          return '';
        },
      );
      on(
        (args) => args[0] === 'config' && args[1] === '--local' && args[2] === '--get',
        () => (oursDriver === undefined ? { throw: true, message: 'git config exited 1' } : `${oursDriver}\n`),
      );
      on(
        (args) => args[0] === 'config' && args[1] === '--local' && args[2] === '--unset',
        () => {
          oursDriver = undefined;
          return '';
        },
      );
      handle = await startMergeOrchestrator(cfg);
      mocks.calls.length = 0;

      expect(await quiesceMergeOrchestrators(5000)).toBe(true);

      expect(mocks.calls.some((call) =>
        call.args[0] === 'config' && call.args[1] === '--local' && call.args[2] === '--unset' && call.args[3] === 'merge.ours.driver',
      )).toBe(true);
    } finally {
      await handle?.drainAndStop();
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('reports no branch as unmerged when a drain meets a quiesce', async () => {
    const repoRoot = makeRepoRoot();
    let handle: Awaited<ReturnType<typeof startMergeOrchestrator>> | undefined;
    let release: () => void = () => undefined;
    let drained: Promise<unknown> | undefined;
    try {
      // A long drain bound: the drain must end by the merge, not by the bound.
      const cfg = { ...defaultConfig(repoRoot), pollIntervalMs: 10000, drainTimeoutMs: 30000 };
      defaultHappyPath(repoRoot, cfg.leaderBranch);
      aliceConflictsBobMerges();
      handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');
      await handle.registerWorker('bob');
      release = holdLeaderInbox();
      const poll = handle.pollOnce();
      await vi.waitFor(() => {
        expect(mocks.calls.some((c) => c.args[0] === 'merge-tree' && c.args.at(-1) === 'a-1')).toBe(true);
      }, { timeout: 5000, interval: 20 });

      // Both calls start while alice's transition still holds the merge lock: the drain then meets the quiesce.
      const quiescing = quiesceMergeOrchestrators(5000);
      drained = handle.drainAndStop();
      release();
      await poll;

      expect(await drained).toEqual({ unmerged: [] });
      expect(await quiescing).toBe(true);
    } finally {
      release();
      await (drained ?? handle?.drainAndStop());
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('removes the sentinel of a succeeded fan-out rebase before its event write, so a passed quiesce bound leaves none', async () => {
    const repoRoot = makeRepoRoot();
    let handle: Awaited<ReturnType<typeof startMergeOrchestrator>> | undefined;
    let releaseSuccess: () => void = () => undefined;
    try {
      const cfg = { ...defaultConfig(repoRoot), pollIntervalMs: 10000 };
      defaultHappyPath(repoRoot, cfg.leaderBranch);
      const bobWtPath = omcPath(repoRoot, 'team', sanitizeName(cfg.teamName), 'worktrees', sanitizeName('bob'));
      const sentinel = join(bobWtPath, '.hook-paused');
      let aliceCount = 0;
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchA}`,
        () => {
          aliceCount += 1;
          return aliceCount === 1 ? `${leaderHeadSha}\n` : 'a-1\n';
        },
      );
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchB}`,
        () => `${leaderHeadSha}\n`,
      );
      on((args) => args[0] === 'merge-tree', () => '');
      on((args, cwd) => args[0] === 'rebase' && cwd === bobWtPath, () => '');

      // The rebase of bob has succeeded and its event write is held: the sentinel is looked at during that write.
      let sentinelAtSuccess: boolean | undefined;
      eventHold.holds.set('rebase_succeeded', () => new Promise<void>((resolve) => {
        sentinelAtSuccess = existsSync(sentinel);
        releaseSuccess = resolve;
      }));
      handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');
      await handle.registerWorker('bob');
      const poll = handle.pollOnce();
      await vi.waitFor(() => {
        expect(sentinelAtSuccess).toBeDefined();
      }, { timeout: 5000, interval: 20 });

      // The bound passes while the event write is still pending.
      expect(await quiesceMergeOrchestrators(50)).toBe(false);
      releaseSuccess();
      eventHold.holds.delete('rebase_succeeded');
      await poll;

      expect(sentinelAtSuccess).toBe(false);
      expect(existsSync(sentinel)).toBe(false);
      expect(await quiesceMergeOrchestrators(5000)).toBe(true);
    } finally {
      releaseSuccess();
      eventHold.holds.delete('rebase_succeeded');
      await handle?.drainAndStop();
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('starts no fan-out rebase once quiesce has begun', async () => {
    const repoRoot = makeRepoRoot();
    let handle: Awaited<ReturnType<typeof startMergeOrchestrator>> | undefined;
    let releaseMerge: () => void = () => undefined;
    try {
      const cfg = { ...defaultConfig(repoRoot), pollIntervalMs: 10000 };
      defaultHappyPath(repoRoot, cfg.leaderBranch);
      const bobWtPath = omcPath(repoRoot, 'team', sanitizeName(cfg.teamName), 'worktrees', sanitizeName('bob'));
      aliceMergesBobRebases(bobWtPath);

      // Alice's merge is done and its event write is held: bob's fan-out rebase is the next step.
      let holding = false;
      eventHold.holds.set('merge_succeeded', () => new Promise<void>((resolve) => {
        holding = true;
        releaseMerge = resolve;
      }));
      handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');
      await handle.registerWorker('bob');
      const poll = handle.pollOnce();
      await vi.waitFor(() => {
        expect(holding).toBe(true);
      }, { timeout: 5000, interval: 20 });

      const quiescing = quiesceMergeOrchestrators(5000);
      releaseMerge();
      eventHold.holds.delete('merge_succeeded');
      expect(await quiescing).toBe(true);
      await poll;

      expect(rebasesIn(bobWtPath)).toHaveLength(0);
    } finally {
      releaseMerge();
      eventHold.holds.delete('merge_succeeded');
      await handle?.drainAndStop();
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('finishes the fan-out rebase that quiesce stopped, once resumed', async () => {
    const repoRoot = makeRepoRoot();
    let handle: Awaited<ReturnType<typeof startMergeOrchestrator>> | undefined;
    let releaseMerge: () => void = () => undefined;
    try {
      const cfg = { ...defaultConfig(repoRoot), pollIntervalMs: 10000 };
      defaultHappyPath(repoRoot, cfg.leaderBranch);
      const bobWtPath = omcPath(repoRoot, 'team', sanitizeName(cfg.teamName), 'worktrees', sanitizeName('bob'));
      aliceMergesBobRebases(bobWtPath);

      let holding = false;
      eventHold.holds.set('merge_succeeded', () => new Promise<void>((resolve) => {
        holding = true;
        releaseMerge = resolve;
      }));
      handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');
      await handle.registerWorker('bob');
      const poll = handle.pollOnce();
      await vi.waitFor(() => {
        expect(holding).toBe(true);
      }, { timeout: 5000, interval: 20 });

      // Quiesce arrives during alice's merge: the fan-out stops before bob and leaves bob owed.
      const quiescing = quiesceMergeOrchestrators(5000);
      releaseMerge();
      eventHold.holds.delete('merge_succeeded');
      expect(await quiescing).toBe(true);
      await poll;
      expect(rebasesIn(bobWtPath)).toHaveLength(0);

      resumeMergeOrchestrators();
      await vi.waitFor(() => {
        expect(rebasesIn(bobWtPath)).toHaveLength(1);
      }, { timeout: 5000, interval: 20 });
    } finally {
      releaseMerge();
      eventHold.holds.delete('merge_succeeded');
      await handle?.drainAndStop();
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('resumes on the next call when git refused the lease of the first, and the poll clock restarts', async () => {
    const repoRoot = makeRepoRoot();
    let handle: Awaited<ReturnType<typeof startMergeOrchestrator>> | undefined;
    try {
      const cfg = defaultConfig(repoRoot);
      defaultHappyPath(repoRoot, cfg.leaderBranch);
      let bobCommitted = false;
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchA}`,
        () => `${leaderHeadSha}\n`,
      );
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchB}`,
        () => (bobCommitted ? 'b-1\n' : `${leaderHeadSha}\n`),
      );
      on((args) => args[0] === 'merge-tree', () => '');
      let oursDriver: string | undefined;
      let refusedSets = 0;
      on(
        (args) => args[0] === 'config' && args[1] === '--local' && args[2] === 'merge.ours.driver' && args.length === 4,
        (args) => {
          if (refusedSets > 0) {
            refusedSets -= 1;
            return { throw: true, message: 'git config refused' };
          }
          oursDriver = args[3];
          return '';
        },
      );
      on(
        (args) => args[0] === 'config' && args[1] === '--local' && args[2] === '--get',
        () => (oursDriver === undefined ? { throw: true, message: 'git config exited 1' } : `${oursDriver}\n`),
      );
      on(
        (args) => args[0] === 'config' && args[1] === '--local' && args[2] === '--unset',
        () => {
          oursDriver = undefined;
          return '';
        },
      );
      handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');
      await handle.registerWorker('bob');
      expect(await quiesceMergeOrchestrators(5000)).toBe(true);

      // git refuses the lease on this resume: it throws and quiesce stays in place.
      refusedSets = 1;
      expect(() => resumeMergeOrchestrators()).toThrow();
      resumeMergeOrchestrators();
      bobCommitted = true;

      await vi.waitFor(() => {
        expect(oursDriver).toBe('true');
        expect(mergesOf('bob')).toHaveLength(1);
      }, { timeout: 5000, interval: 20 });
    } finally {
      await handle?.drainAndStop();
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('resumes every quiesced orchestrator when git refuses the lease of the first, and a retry resumes only that one', async () => {
    const repoRoot = makeRepoRoot();
    const handles: Awaited<ReturnType<typeof startMergeOrchestrator>>[] = [];
    try {
      const first = defaultConfig(repoRoot);
      // A second team in the same repo, so both orchestrators hold the harness lease.
      const second = { ...defaultConfig(repoRoot), teamName: 'other-team' };
      defaultHappyPath(repoRoot, first.leaderBranch);
      let oursDriver: string | undefined;
      let refusedSets = 0;
      on(
        (args) => args[0] === 'config' && args[1] === '--local' && args[2] === 'merge.ours.driver' && args.length === 4,
        (args) => {
          if (refusedSets > 0) {
            refusedSets -= 1;
            return { throw: true, message: 'git config refused' };
          }
          oursDriver = args[3];
          return '';
        },
      );
      on(
        (args) => args[0] === 'config' && args[1] === '--local' && args[2] === '--get',
        () => (oursDriver === undefined ? { throw: true, message: 'git config exited 1' } : `${oursDriver}\n`),
      );
      on(
        (args) => args[0] === 'config' && args[1] === '--local' && args[2] === '--unset',
        () => {
          oursDriver = undefined;
          return '';
        },
      );
      handles.push(await startMergeOrchestrator(first));
      handles.push(await startMergeOrchestrator(second));
      expect(await quiesceMergeOrchestrators(5000)).toBe(true);

      // git refuses the lease of the first resume only. The error comes out at the end, and the second orchestrator has resumed.
      refusedSets = 1;
      expect(() => resumeMergeOrchestrators()).toThrow('git config refused');
      expect(oursDriver).toBe('true');

      // A resume takes the lease with one git call. The retry makes it for the first orchestrator alone; the second one is already running.
      const commonDirReads = (): number =>
        mocks.calls.filter((call) => call.args[0] === 'rev-parse' && call.args[1] === '--git-common-dir').length;
      const beforeRetry = commonDirReads();
      resumeMergeOrchestrators();
      expect(commonDirReads() - beforeRetry).toBe(1);

      // Nothing is quiesced now, so another call takes no lease.
      const beforeNoop = commonDirReads();
      resumeMergeOrchestrators();
      expect(commonDirReads() - beforeNoop).toBe(0);
    } finally {
      for (const handle of handles) await handle.drainAndStop();
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

describe('drainAndStop suppresses fan-out rebase', () => {
  it('removes harness merge attributes only after the last merge of the drain', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = { ...defaultConfig(repoRoot), drainTimeoutMs: 500 };
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      const branchA = `omc-team/demo-team/${sanitizeName('alice')}`;
      const branchB = `omc-team/demo-team/${sanitizeName('bob')}`;
      let aliceCount = 0;
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchA}`,
        () => {
          aliceCount += 1;
          return aliceCount === 1 ? `${leaderHeadSha}\n` : 'a-1\n';
        },
      );
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchB}`,
        () => `${leaderHeadSha}\n`,
      );
      on(
        (args) => args[0] === 'merge-tree',
        () => '',
      );

      // The driver is stored by `config --local`; `--get` exits 1 while the key is unset, as git does.
      let oursDriver: string | undefined;
      on(
        (args) => args[0] === 'config' && args[1] === '--local' && args[2] === 'merge.ours.driver' && args.length === 4,
        (args) => {
          oursDriver = args[3];
          return '';
        },
      );
      on(
        (args) => args[0] === 'config' && args[1] === '--local' && args[2] === '--get',
        () => (oursDriver === undefined ? { throw: true, message: 'git config exited 1' } : `${oursDriver}\n`),
      );
      on(
        (args) => args[0] === 'config' && args[1] === '--local' && args[2] === '--unset',
        () => {
          oursDriver = undefined;
          return '';
        },
      );

      const handle = await startMergeOrchestrator({
        ...cfg,
        pollIntervalMs: 10000,
      });
      await handle.registerWorker('alice');
      await handle.registerWorker('bob');
      mocks.calls.length = 0;

      expect(await handle.drainAndStop()).toEqual({ unmerged: [] });

      const mergeIndexes = mocks.calls.flatMap((call, index) => (call.args[0] === 'merge' ? [index] : []));
      const unsetIndex = mocks.calls.findIndex((call) =>
        call.args[0] === 'config' && call.args[1] === '--local' && call.args[2] === '--unset' && call.args[3] === 'merge.ours.driver',
      );
      expect(mergeIndexes.length).toBeGreaterThan(0);
      expect(unsetIndex).toBeGreaterThan(Math.max(...mergeIndexes));
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('refuses to start on an unreadable harness merge ledger instead of treating it as absent', () => {
    const repoRoot = makeRepoRoot();
    try {
      writeFileSync(join(repoRoot, 'omc-harness-merge.json'), '{"leases": [');
      expect(() => configureHarnessMergeAttributes(repoRoot)).toThrow(/is unreadable/);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('keeps a driver the user sets after OMC when the lease is released', () => {
    const repoRoot = makeRepoRoot();
    try {
      let oursDriver: string | undefined;
      on(
        (args) => args[0] === 'config' && args[1] === '--local' && args[2] === 'merge.ours.driver' && args.length === 4,
        (args) => {
          oursDriver = args[3];
          return '';
        },
      );
      on(
        (args) => args[0] === 'config' && args[1] === '--local' && args[2] === '--get',
        () => (oursDriver === undefined ? { throw: true, message: 'git config exited 1' } : `${oursDriver}\n`),
      );
      on(
        (args) => args[0] === 'config' && args[1] === '--local' && args[2] === '--unset',
        () => {
          oursDriver = undefined;
          return '';
        },
      );
      const lease = configureHarnessMergeAttributes(repoRoot);
      expect(oursDriver).toBe('true');
      oursDriver = 'my-driver';
      removeHarnessMergeAttributes(repoRoot, lease);
      expect(oursDriver).toBe('my-driver');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('keeps a driver the user changes after OMC when the lease is released', () => {
    const repoRoot = makeRepoRoot();
    try {
      let oursDriver: string | undefined = 'my-driver';
      on(
        (args) => args[0] === 'config' && args[1] === '--local' && args[2] === 'merge.ours.driver' && args.length === 4,
        (args) => {
          oursDriver = args[3];
          return '';
        },
      );
      on(
        (args) => args[0] === 'config' && args[1] === '--local' && args[2] === '--get',
        () => (oursDriver === undefined ? { throw: true, message: 'git config exited 1' } : `${oursDriver}\n`),
      );
      on(
        (args) => args[0] === 'config' && args[1] === '--local' && args[2] === '--unset',
        () => {
          oursDriver = undefined;
          return '';
        },
      );
      const lease = configureHarnessMergeAttributes(repoRoot);
      expect(oursDriver).toBe('my-driver');
      oursDriver = 'user-driver';
      removeHarnessMergeAttributes(repoRoot, lease);
      expect(oursDriver).toBe('user-driver');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('emits no rebase_triggered events for merges that complete during drain', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = { ...defaultConfig(repoRoot), drainTimeoutMs: 500 };
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      const branchA = `omc-team/demo-team/${sanitizeName('alice')}`;
      const branchB = `omc-team/demo-team/${sanitizeName('bob')}`;
      // Alice's new commit is first observed during drain.
      let aliceCount = 0;
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchA}`,
        () => {
          aliceCount += 1;
          return aliceCount === 1 ? `${leaderHeadSha}\n` : 'a-1\n';
        },
      );
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchB}`,
        () => `${leaderHeadSha}\n`,
      );
      on(
        (args) => args[0] === 'merge-tree',
        () => '',
      );

      // Use a long poll interval so the regular poller does not run a merge
      // before drainAndStop fires — the drain itself must execute the merge,
      // exercising the post-stop fan-out guard.
      const handle = await startMergeOrchestrator({
        ...cfg,
        pollIntervalMs: 10000,
      });
      await handle.registerWorker('alice');
      await handle.registerWorker('bob');

      expect(await handle.drainAndStop()).toEqual({ unmerged: [] });
      expect(mocks.calls).toContainEqual(expect.objectContaining({
        args: ['merge', '--no-ff', '-m', `Merge ${branchA} into ${leaderHeadSha}`, 'a-1'],
      }));

      // Read the orchestrator event log: there must be no rebase_triggered or
      // rebase_succeeded events emitted (fan-out is suppressed after stop).
      const eventLog = omcPath(
        repoRoot,
        'state',
        'team',
        sanitizeName(cfg.teamName),
        'orchestrator-events.jsonl',
      );
      const lines = existsSync(eventLog)
        ? readFileSync(eventLog, 'utf-8')
            .trim()
            .split('\n')
            .filter((l) => l.length > 0)
            .map((l) => JSON.parse(l) as { type: string; worker?: string })
        : [];
      const fanOutTypes = lines.filter(
        (e) => e.type === 'rebase_triggered' || e.type === 'rebase_succeeded' || e.type === 'rebase_conflict',
      );
      expect(fanOutTypes).toEqual([]);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Review round on #135: leader ref prefix, merger reuse, symlinked state dir,
// rebase that never started.
// ---------------------------------------------------------------------------

describe('leader ref prefix and merger reuse', () => {
  it('passes the stripped leader branch name to git worktree add for a refs/heads/ leader', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = { ...defaultConfig(repoRoot), leaderBranch: 'refs/heads/feat/integration' };
      defaultHappyPath(repoRoot, 'feat/integration');

      const handle = await startMergeOrchestrator(cfg);
      await handle.drainAndStop();

      expect(mocks.calls).toContainEqual(expect.objectContaining({
        cmd: 'git',
        args: ['worktree', 'add', '--force', '--detach', expect.any(String), 'feat/integration'],
      }));
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('leaves a reused merger alone when it is already on a detached HEAD', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = defaultConfig(repoRoot);
      const mergerPath = omcPath(repoRoot, 'team', sanitizeName(cfg.teamName), 'merger');
      mkdirSync(mergerPath, { recursive: true });
      on(
        (args) => args[0] === 'worktree' && args[1] === 'list',
        () => `worktree ${mergerPath}\n`,
      );
      on(
        (args, cwd) => args[0] === 'symbolic-ref' && cwd === mergerPath,
        () => ({ throwStatus: 1 }),
      );
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      const handle = await startMergeOrchestrator(cfg);
      await handle.drainAndStop();

      expect(mocks.calls.some((c) => c.args[0] === 'checkout' && c.cwd === mergerPath)).toBe(false);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('reuses a registered merger when the state dir is reached through a symlink', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const realState = join(repoRoot, 'real-state');
      const linkState = join(repoRoot, 'link-state');
      mkdirSync(realState, { recursive: true });
      symlinkSync(realState, linkState);
      process.env.OMC_STATE_DIR = linkState;
      const cfg = defaultConfig(repoRoot);
      const mergerPath = omcPath(repoRoot, 'team', sanitizeName(cfg.teamName), 'merger');
      mkdirSync(mergerPath, { recursive: true });
      const canonicalMergerPath = realpathSync(mergerPath);
      on(
        (args) => args[0] === 'worktree' && args[1] === 'list',
        () => `worktree ${canonicalMergerPath}\n`,
      );
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      const handle = await startMergeOrchestrator(cfg);
      await handle.drainAndStop();

      expect(mocks.calls.some((c) => c.args[0] === 'worktree' && c.args[1] === 'add')).toBe(false);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('rebases a worker onto the stripped name of a refs/heads/ leader', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = { ...defaultConfig(repoRoot), leaderBranch: 'refs/heads/feat/integration' };
      defaultHappyPath(repoRoot, 'feat/integration');

      const bobWtPath = omcPath(
        repoRoot,
        'team',
        sanitizeName(cfg.teamName),
        'worktrees',
        sanitizeName('bob'),
      );
      const branchA = `omc-team/demo-team/${sanitizeName('alice')}`;
      const branchB = `omc-team/demo-team/${sanitizeName('bob')}`;
      let aCount = 0;
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchA}`,
        () => {
          aCount += 1;
          return aCount === 1 ? `${leaderHeadSha}\n` : 'a-1\n';
        },
      );
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchB}`,
        () => `${leaderHeadSha}\n`,
      );
      on((args) => args[0] === 'merge-tree', () => '');
      on(
        (args, cwd) => args[0] === 'rebase' && cwd === bobWtPath,
        () => '',
      );

      const handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');
      await handle.registerWorker('bob');

      const eventLog = omcPath(
        repoRoot,
        'state',
        'team',
        sanitizeName(cfg.teamName),
        'orchestrator-events.jsonl',
      );
      await vi.waitFor(() => {
        expect(existsSync(eventLog)).toBe(true);
        const events = readFileSync(eventLog, 'utf-8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { type: string; worker?: string });
        expect(events.some((e) => e.type === 'rebase_succeeded' && e.worker === 'bob')).toBe(true);
      }, { timeout: 5000, interval: 20 });
      await handle.drainAndStop();

      expect(mocks.calls).toContainEqual(expect.objectContaining({
        cmd: 'git',
        args: ['rebase', 'feat/integration'],
        cwd: bobWtPath,
      }));
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('detaches a reused merger that is on another branch, without checking out the leader branch', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = defaultConfig(repoRoot);
      const mergerPath = omcPath(repoRoot, 'team', sanitizeName(cfg.teamName), 'merger');
      mkdirSync(mergerPath, { recursive: true });
      on(
        (args) => args[0] === 'worktree' && args[1] === 'list',
        () => `worktree ${mergerPath}\n`,
      );
      on(
        (args, cwd) => args[0] === 'symbolic-ref' && cwd === mergerPath,
        () => 'refs/heads/other-branch\n',
      );
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      const handle = await startMergeOrchestrator(cfg);
      await handle.drainAndStop();

      const detach = mocks.calls.filter((c) => c.args[0] === 'checkout' && c.cwd === mergerPath);
      expect(detach).toEqual([expect.objectContaining({ args: ['checkout', '--force', '--detach'] })]);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('detaches a reused merger that is still on the leader branch so that no merge moves the leader ref', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = defaultConfig(repoRoot);
      const mergerPath = omcPath(repoRoot, 'team', sanitizeName(cfg.teamName), 'merger');
      mkdirSync(mergerPath, { recursive: true });
      on(
        (args) => args[0] === 'worktree' && args[1] === 'list',
        () => `worktree ${mergerPath}\n`,
      );
      on(
        (args, cwd) => args[0] === 'symbolic-ref' && cwd === mergerPath,
        () => `refs/heads/${cfg.leaderBranch}\n`,
      );
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      const handle = await startMergeOrchestrator(cfg);
      await handle.drainAndStop();

      expect(mocks.calls.filter((c) => c.args[0] === 'checkout' && c.cwd === mergerPath)).toEqual([
        expect.objectContaining({ args: ['checkout', '--force', '--detach'] }),
      ]);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('reports the git error when a reused merger cannot be switched to the leader branch', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = defaultConfig(repoRoot);
      const mergerPath = omcPath(repoRoot, 'team', sanitizeName(cfg.teamName), 'merger');
      mkdirSync(mergerPath, { recursive: true });
      on(
        (args) => args[0] === 'worktree' && args[1] === 'list',
        () => `worktree ${mergerPath}\n`,
      );
      on(
        (args, cwd) => args[0] === 'symbolic-ref' && cwd === mergerPath,
        () => 'refs/heads/other-branch\n',
      );
      on(
        (args, cwd) => args[0] === 'checkout' && cwd === mergerPath,
        () => ({ throwStatus: 128, stderr: 'fatal: Unable to create index.lock: File exists.' }),
      );
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      await expect(startMergeOrchestrator(cfg)).rejects.toThrow(
        /Could not detach merger worktree.*index\.lock/,
      );
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

describe('rebase that git refuses to start', () => {
  it('does not report a rebase conflict when no rebase state was entered', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = defaultConfig(repoRoot);
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      const bobWtPath = omcPath(
        repoRoot,
        'team',
        sanitizeName(cfg.teamName),
        'worktrees',
        sanitizeName('bob'),
      );
      const branchA = `omc-team/demo-team/${sanitizeName('alice')}`;
      const branchB = `omc-team/demo-team/${sanitizeName('bob')}`;
      let aCount = 0;
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchA}`,
        () => {
          aCount += 1;
          return aCount === 1 ? `${leaderHeadSha}\n` : 'a-1\n';
        },
      );
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchB}`,
        () => `${leaderHeadSha}\n`,
      );
      on((args) => args[0] === 'merge-tree', () => '');
      // Dirty worktree: git exits before it writes any rebase state directory.
      on(
        (args, cwd) => args[0] === 'rebase' && cwd === bobWtPath,
        () => ({ throwStatus: 128, stderr: 'cannot rebase: You have unstaged changes.' }),
      );

      const handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');
      await handle.registerWorker('bob');

      const eventLog = omcPath(
        repoRoot,
        'state',
        'team',
        sanitizeName(cfg.teamName),
        'orchestrator-events.jsonl',
      );
      await vi.waitFor(() => {
        expect(existsSync(eventLog)).toBe(true);
        const events = readFileSync(eventLog, 'utf-8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { type: string; worker?: string });
        expect(events.some((e) => e.type === 'rebase_start_failed' && e.worker === 'bob')).toBe(true);
      }, { timeout: 5000, interval: 20 });
      await handle.drainAndStop();

      const events = readFileSync(eventLog, 'utf-8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { type: string; worker?: string });
      expect(events.some((e) => e.type === 'rebase_conflict')).toBe(false);
      expect(events).toContainEqual(expect.objectContaining({
        type: 'rebase_start_failed',
        worker: 'bob',
        reason: expect.stringContaining('unstaged changes'),
      }));
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('removes the sentinel before the rebase_start_failed event write', async () => {
    const repoRoot = makeRepoRoot();
    let handle: Awaited<ReturnType<typeof startMergeOrchestrator>> | undefined;
    let releaseFailure: () => void = () => undefined;
    try {
      const cfg = defaultConfig(repoRoot);
      defaultHappyPath(repoRoot, cfg.leaderBranch);
      const bobWtPath = omcPath(repoRoot, 'team', sanitizeName(cfg.teamName), 'worktrees', sanitizeName('bob'));
      const sentinel = join(bobWtPath, '.hook-paused');
      const branchA = `omc-team/demo-team/${sanitizeName('alice')}`;
      const branchB = `omc-team/demo-team/${sanitizeName('bob')}`;
      let aCount = 0;
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchA}`,
        () => {
          aCount += 1;
          return aCount === 1 ? `${leaderHeadSha}\n` : 'a-1\n';
        },
      );
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchB}`,
        () => `${leaderHeadSha}\n`,
      );
      on((args) => args[0] === 'merge-tree', () => '');
      on(
        (args, cwd) => args[0] === 'rebase' && cwd === bobWtPath,
        () => ({ throwStatus: 128, stderr: 'cannot rebase: You have unstaged changes.' }),
      );

      // git refused the rebase and the failure event write is held: the sentinel is looked at during that write.
      let sentinelAtFailure: boolean | undefined;
      eventHold.holds.set('rebase_start_failed', () => new Promise<void>((resolve) => {
        sentinelAtFailure = existsSync(sentinel);
        releaseFailure = resolve;
      }));
      handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice');
      await handle.registerWorker('bob');
      const poll = handle.pollOnce();
      await vi.waitFor(() => {
        expect(sentinelAtFailure).toBeDefined();
      }, { timeout: 5000, interval: 20 });
      expect(sentinelAtFailure).toBe(false);

      releaseFailure();
      eventHold.holds.delete('rebase_start_failed');
      await poll;
    } finally {
      releaseFailure();
      eventHold.holds.delete('rebase_start_failed');
      await handle?.drainAndStop();
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Leader reflog reachability batching
// ---------------------------------------------------------------------------

describe('leader reflog ancestry batching', () => {
  it('checks every reflog tip against the leader in one rev-list call', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = { ...defaultConfig(repoRoot), pollIntervalMs: 10000 };
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      const tips = ['1'.repeat(40), '2'.repeat(40), '3'.repeat(40)];
      const workerSha = '4'.repeat(40);
      const branchName = `omc-team/${cfg.teamName}/${sanitizeName('alice')}`;
      on(
        (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchName}`,
        () => `${workerSha}\n`,
      );
      on(
        (args) => args[0] === 'reflog' && args[1] === 'show',
        () => `${tips.join('\n')}\n`,
      );
      on(
        (args) => args[0] === 'cat-file' && args[1] === '--batch-check',
        (_args, _cwd, options) => {
          const input = options?.input ?? '';
          return input.split('\n').filter(Boolean).map((sha) => `${sha} commit 123`).join('\n');
        },
      );
      on(
        (args) => args[0] === 'rev-list' && args[1] === '--no-walk',
        () => '',
      );

      const handle = await startMergeOrchestrator(cfg);
      await handle.registerWorker('alice', leaderHeadSha);

      const revListCall = mocks.calls.find(
        (c) => c.args[0] === 'rev-list' && c.args[1] === '--no-walk',
      );
      expect(revListCall?.args).toEqual(['rev-list', '--no-walk', '--stdin', '--not', leaderHeadSha]);
      expect(revListCall?.options?.input?.trim().split('\n')).toEqual(tips);
      const perTipAncestry = mocks.calls.filter(
        (c) => c.args[0] === 'merge-base' && c.args[1] === '--is-ancestor'
          && tips.includes(c.args[3] ?? ''),
      );
      expect(perTipAncestry).toEqual([]);

      await handle.drainAndStop();
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Worker reflog read
// ---------------------------------------------------------------------------

describe('worker reflog read', () => {
  it('reads a worker reflog longer than the default 1 MiB output buffer', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const cfg = { ...defaultConfig(repoRoot), pollIntervalMs: 10000 };
      defaultHappyPath(repoRoot, cfg.leaderBranch);

      // The leader dropped this commit: it is in the leader reflog, and the worker carries its change.
      const droppedSha = 'd'.repeat(40);
      const parentSha = 'c'.repeat(40);
      const baseSha = 'f'.repeat(40);
      const workerSha = '4'.repeat(40);
      const branchName = `omc-team/${cfg.teamName}/${sanitizeName('alice')}`;
      // The dropped commit is the newest worker tip. The other tips push the listing past 1 MiB (41 bytes per line).
      const workerReflog = `${[droppedSha, ...Array.from({ length: 26000 }, () => 'e'.repeat(40))].join('\n')}\n`;
      undoneChange.droppedCommit = droppedSha;
      try {
        on(
          (args) => args[0] === 'rev-parse' && args[1] === `refs/heads/${branchName}`,
          () => `${workerSha}\n`,
        );
        on(
          (args) => args[0] === 'reflog' && args[1] === 'show',
          () => `${droppedSha}\n`,
        );
        on(
          (args) => args[0] === 'rev-parse' && args[1] === '--verify' && args[3] === `${droppedSha}^`,
          () => `${parentSha}\n`,
        );
        on(
          (args) => args[0] === 'cat-file' && args[1] === '--batch-check',
          (_args, _cwd, options) => (options?.input ?? '').split('\n').filter(Boolean).map((sha) => `${sha} commit 123`).join('\n'),
        );
        on(
          (args) => args[0] === 'rev-list' && args[1] === '--no-walk',
          () => `${droppedSha}\n`,
        );
        on(
          (args) => args[0] === 'log' && args.includes('-g'),
          (_args, _cwd, options) => {
            // As with execFileSync, a listing beyond maxBuffer fails; the default is 1 MiB.
            if (Buffer.byteLength(workerReflog) > (options?.maxBuffer ?? 1024 * 1024)) {
              return { throw: true, message: 'stdout maxBuffer length exceeded' };
            }
            return workerReflog;
          },
        );
        // Matched before the generic merge-base handler: the base must be a commit id to be kept.
        mocks.handlers.unshift({
          match: (args) => args[0] === 'merge-base' && args[1] === '--all',
          handler: () => `${baseSha}\n`,
        });

        const handle = await startMergeOrchestrator(cfg);
        await handle.registerWorker('alice', leaderHeadSha);

        const eventLog = omcPath(repoRoot, 'state', 'team', sanitizeName(cfg.teamName), 'orchestrator-events.jsonl');
        expect(existsSync(eventLog)).toBe(true);
        const types = readFileSync(eventLog, 'utf-8')
          .trim()
          .split('\n')
          .map((l) => (JSON.parse(l) as { type: string }).type);
        expect(types).toContain('worker_withdrawn');

        await handle.drainAndStop();
      } finally {
        undoneChange.droppedCommit = undefined;
      }
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});
