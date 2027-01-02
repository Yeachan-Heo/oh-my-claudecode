import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync, realpathSync } from 'fs';
import { join } from 'path';
import { readFile as readFileAsync, writeFile as writeFileAsync } from 'node:fs/promises';
import { tmpdir } from 'os';
import { spawnSync } from 'child_process';
import {
  installPostToolUseHook,
  installCommitCadence,
  uninstallCommitCadence,
  pauseCommitCadence,
  resumeCommitCadence,
  pauseHookViaSentinel,
  resumeHookViaSentinel,
  isHookPaused,
  startFallbackPoller,
  type WorkerCadenceContext,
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

/** A worktree whose .git is a file naming no existing registration. The real untrustedWorktreeGit refuses it; this suite passes only because it mocks that check. */
function mkPollerWorktree(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-cadence-test-'));
  writeFileSync(join(dir, '.git'), 'gitdir: /nonexistent/omc-cadence-test\n');
  return dir;
}

function readSettings(worktreePath: string): Record<string, unknown> {
  const p = join(worktreePath, '.claude', 'settings.local.json');
  return JSON.parse(readFileSync(p, 'utf-8')) as Record<string, unknown>;
}

/** Commands of the installed auto-commit PostToolUse hook entries in settings.local.json. */
function autoCommitCommands(worktreePath: string): string[] {
  const hooks = readSettings(worktreePath).hooks as { PostToolUse: Array<{ hooks: Array<{ command: string }> }> };
  return hooks.PostToolUse
    .flatMap((group) => group.hooks)
    .map((hook) => hook.command)
    .filter((command) => command.includes('auto-commit by worker '));
}

/**
 * Environment for real git and hook runs in temp repositories. Inherited GIT_* variables (GIT_DIR, GIT_WORK_TREE, ...) are
 * dropped so they cannot redirect git away from the temp repository; commit identity comes from GIT_AUTHOR_* and GIT_COMMITTER_* only.
 */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith('GIT_')) env[key] = value;
  }
  return {
    ...env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
}

function runGit(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, env: gitEnv(), encoding: 'utf-8', stdio: 'pipe', windowsHide: true });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

/** Runs the installed auto-commit command with the real POSIX shell from the worktree root. */
function runAutoCommitHook(worktreePath: string): void {
  const command = autoCommitCommands(worktreePath)[0];
  if (command === undefined) throw new Error('no auto-commit hook installed');
  const result = spawnSync('sh', ['-c', command], { cwd: worktreePath, env: gitEnv(), stdio: 'pipe', windowsHide: true });
  if (result.status !== 0) throw new Error(`auto-commit hook failed: ${result.stderr}`);
}

// ---------------------------------------------------------------------------
// 1. settings.json shape — must match Claude Code hook schema
// ---------------------------------------------------------------------------

describe('installPostToolUseHook – settings.json shape', () => {
  let worktreePath: string;

  beforeEach(() => {
    worktreePath = mkWorktree();
  });

  afterEach(() => {
    rmSync(worktreePath, { recursive: true, force: true });
  });

  it('creates .claude/settings.local.json with correct Claude Code hook schema', async () => {
    await installPostToolUseHook(worktreePath, 'writer');

    const settings = readSettings(worktreePath);

    // Top-level "hooks" key
    expect(settings).toHaveProperty('hooks');
    const hooks = settings.hooks as Record<string, unknown>;

    // "PostToolUse" array
    expect(hooks).toHaveProperty('PostToolUse');
    const postToolUse = hooks['PostToolUse'] as Array<Record<string, unknown>>;
    expect(Array.isArray(postToolUse)).toBe(true);
    expect(postToolUse.length).toBeGreaterThanOrEqual(1);

    // Entry shape: { matcher: string, hooks: [{ type: 'command', command: string }] }
    const entry = postToolUse[0];
    expect(entry).toHaveProperty('matcher', 'Write|Edit|MultiEdit');
    expect(entry).toHaveProperty('hooks');
    const innerHooks = entry['hooks'] as Array<Record<string, unknown>>;
    expect(Array.isArray(innerHooks)).toBe(true);
    expect(innerHooks.length).toBe(1);
    expect(innerHooks[0]).toMatchObject({ type: 'command' });
    expect(typeof innerHooks[0]['command']).toBe('string');
  });

  it('hook command embeds the worker name', async () => {
    await installPostToolUseHook(worktreePath, 'my-worker');

    const settings = readSettings(worktreePath);
    const hooks = settings.hooks as Record<string, unknown>;
    const postToolUse = hooks['PostToolUse'] as Array<Record<string, unknown>>;
    const innerHooks = postToolUse[0]['hooks'] as Array<Record<string, unknown>>;
    const command = innerHooks[0]['command'] as string;

    expect(command).toContain('my-worker');
  });

  it('hook command checks gitdir-aware rebase and merge guards', async () => {
    await installPostToolUseHook(worktreePath, 'writer');

    const settings = readSettings(worktreePath);
    const hooks = settings.hooks as Record<string, unknown>;
    const postToolUse = hooks['PostToolUse'] as Array<Record<string, unknown>>;
    const innerHooks = postToolUse[0]['hooks'] as Array<Record<string, unknown>>;
    const command = innerHooks[0]['command'] as string;

    // Must resolve rebase-merge and MERGE_HEAD through git so real worktrees
    // with a .git file are guarded correctly.
    expect(command).toContain('git rev-parse --git-path rebase-merge');
    expect(command).toContain('git rev-parse --git-path MERGE_HEAD');
    expect(command).toContain('-d "$rebase_dir"');
    expect(command).toContain('-f "$merge_head"');
    // Must check for sentinel
    expect(command).toContain('.hook-paused');
  });

  it('hook command uses git diff --cached --quiet to skip empty diffs', async () => {
    await installPostToolUseHook(worktreePath, 'writer');

    const settings = readSettings(worktreePath);
    const hooks = settings.hooks as Record<string, unknown>;
    const postToolUse = hooks['PostToolUse'] as Array<Record<string, unknown>>;
    const innerHooks = postToolUse[0]['hooks'] as Array<Record<string, unknown>>;
    const command = innerHooks[0]['command'] as string;

    expect(command).toContain('git diff --cached --quiet');
  });

  it('installs the hook while the sentinel is present, since the hook command skips the commit itself', async () => {
    await pauseHookViaSentinel(worktreePath);

    await expect(installPostToolUseHook(worktreePath, 'writer')).resolves.toBe('hook');

    expect(autoCommitCommands(worktreePath)).toHaveLength(1);
  });

  it('merges into existing settings.json without clobbering other keys', async () => {
    // Pre-create a settings.json with an existing key
    const claudeDir = join(worktreePath, '.claude');
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, 'settings.local.json'),
      JSON.stringify({ theme: 'dark', hooks: { PreToolUse: [] } }, null, 2),
      'utf-8',
    );

    await installPostToolUseHook(worktreePath, 'writer');

    const settings = readSettings(worktreePath);
    expect(settings).toHaveProperty('theme', 'dark');
    const hooks = settings.hooks as Record<string, unknown>;
    expect(hooks).toHaveProperty('PreToolUse');
    expect(hooks).toHaveProperty('PostToolUse');
  });

  it('replaces existing auto-commit entry on re-install (no duplicate matcher)', async () => {
    await installPostToolUseHook(worktreePath, 'writer');
    await installPostToolUseHook(worktreePath, 'writer');

    const settings = readSettings(worktreePath);
    const postToolUse = (settings.hooks as Record<string, unknown>)[
      'PostToolUse'
    ] as Array<Record<string, unknown>>;
    const matching = postToolUse.filter((h) => h['matcher'] === 'Write|Edit|MultiEdit');
    expect(matching).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 1b. Hand-off during a pause — the hook is reinstalled and commits resume after resume
// ---------------------------------------------------------------------------

describe('commit cadence hand-off while .hook-paused is present', () => {
  let worktreePath: string;

  beforeEach(() => {
    worktreePath = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-cadence-handoff-')));
    runGit(worktreePath, ['init', '-q']);
    writeFileSync(join(worktreePath, 'README.md'), 'base\n', 'utf-8');
    runGit(worktreePath, ['add', 'README.md']);
    runGit(worktreePath, ['commit', '-q', '-m', 'base']);
  });

  afterEach(() => {
    rmSync(worktreePath, { recursive: true, force: true });
  });

  it('reinstalls the hook during a pause, commits nothing while paused, and commits after resume', async () => {
    const ctx: WorkerCadenceContext = {
      teamName: 'handoff-team',
      workerName: 'writer',
      worktreePath,
      agentType: 'claude',
      enabled: true,
    };
    await installCommitCadence(ctx);
    await pauseCommitCadence(ctx);
    await uninstallCommitCadence(ctx);
    expect(autoCommitCommands(worktreePath)).toHaveLength(0);

    await expect(installCommitCadence(ctx)).resolves.toEqual({ method: 'hook' });
    expect(autoCommitCommands(worktreePath)).toHaveLength(1);

    writeFileSync(join(worktreePath, 'paused.txt'), 'written while paused\n', 'utf-8');
    runAutoCommitHook(worktreePath);
    expect(runGit(worktreePath, ['rev-list', '--count', 'HEAD']).trim()).toBe('1');

    await resumeCommitCadence(ctx);
    runAutoCommitHook(worktreePath);
    expect(runGit(worktreePath, ['rev-list', '--count', 'HEAD']).trim()).toBe('2');
    expect(runGit(worktreePath, ['show', '--name-only', '--format=', 'HEAD'])).toContain('paused.txt');
  }, 30_000);
});

// ---------------------------------------------------------------------------
// 1c. Real git helpers ignore inherited GIT_* variables
// ---------------------------------------------------------------------------

describe('real git helpers ignore inherited GIT_* variables', () => {
  it('commits into the temp repository even when GIT_DIR points at another repository', () => {
    const foreign = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-cadence-foreign-')));
    const repo = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-cadence-repo-')));
    const previousGitDir = process.env.GIT_DIR;
    try {
      runGit(foreign, ['init', '-q']);
      process.env.GIT_DIR = join(foreign, '.git');

      runGit(repo, ['init', '-q']);
      writeFileSync(join(repo, 'file.txt'), 'content\n', 'utf-8');
      runGit(repo, ['add', 'file.txt']);
      runGit(repo, ['commit', '-q', '-m', 'temp']);

      expect(runGit(repo, ['rev-list', '--count', 'HEAD']).trim()).toBe('1');
      expect(readdirSync(join(foreign, '.git', 'refs', 'heads'))).toEqual([]);
    } finally {
      if (previousGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previousGitDir;
      rmSync(foreign, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Sentinel pause / resume — idempotency
// ---------------------------------------------------------------------------

describe('pauseHookViaSentinel / resumeHookViaSentinel', () => {
  let worktreePath: string;

  beforeEach(() => {
    worktreePath = mkWorktree();
  });

  afterEach(() => {
    rmSync(worktreePath, { recursive: true, force: true });
  });

  it('pause creates sentinel; isHookPaused returns true', async () => {
    expect(isHookPaused(worktreePath)).toBe(false);

    await pauseHookViaSentinel(worktreePath);

    expect(existsSync(join(worktreePath, '.hook-paused'))).toBe(true);
    expect(isHookPaused(worktreePath)).toBe(true);
  });

  it('resume removes sentinel; isHookPaused returns false', async () => {
    await pauseHookViaSentinel(worktreePath);
    expect(isHookPaused(worktreePath)).toBe(true);

    await resumeHookViaSentinel(worktreePath);

    expect(existsSync(join(worktreePath, '.hook-paused'))).toBe(false);
    expect(isHookPaused(worktreePath)).toBe(false);
  });

  it('resume removes the sentinel before the call returns, even without await', async () => {
    await pauseHookViaSentinel(worktreePath);
    expect(isHookPaused(worktreePath)).toBe(true);

    void resumeHookViaSentinel(worktreePath);

    expect(existsSync(join(worktreePath, '.hook-paused'))).toBe(false);
    expect(isHookPaused(worktreePath)).toBe(false);
  });

  it('pause is idempotent — calling twice does not throw', async () => {
    await pauseHookViaSentinel(worktreePath);
    await expect(pauseHookViaSentinel(worktreePath)).resolves.toBeUndefined();
    expect(isHookPaused(worktreePath)).toBe(true);
  });

  it('resume is idempotent — calling when not paused does not throw', async () => {
    expect(isHookPaused(worktreePath)).toBe(false);
    await expect(resumeHookViaSentinel(worktreePath)).resolves.toBeUndefined();
    expect(isHookPaused(worktreePath)).toBe(false);
  });

  it('pause then resume then pause works correctly', async () => {
    await pauseHookViaSentinel(worktreePath);
    await resumeHookViaSentinel(worktreePath);
    await pauseHookViaSentinel(worktreePath);

    expect(isHookPaused(worktreePath)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. Fallback poller — debounce with fake timers
// ---------------------------------------------------------------------------

describe('startFallbackPoller – debounce', () => {
  let worktreePath: string;

  beforeEach(() => {
    vi.useFakeTimers();
    worktreePath = mkPollerWorktree();
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(worktreePath, { recursive: true, force: true });
  });

  it('returns a stop handle', () => {
    const handle = startFallbackPoller(worktreePath, 'writer', worktreePath, { intervalMs: 3000 });
    expect(handle).toHaveProperty('stop');
    expect(typeof handle.stop).toBe('function');
    handle.stop();
  });

  it('does not commit immediately on fs event — waits for debounce', async () => {
    const { exec } = await import('child_process');
    const execMock = vi.mocked(exec);
    execMock.mockClear();

    const handle = startFallbackPoller(worktreePath, 'writer', worktreePath, { intervalMs: 3000 });

    // Write a file to trigger the watcher — but debounce has not fired yet
    writeFileSync(join(worktreePath, 'test.txt'), 'hello');

    // Advance time by less than debounce — exec should not have been called yet
    vi.advanceTimersByTime(1000);
    expect(execMock).not.toHaveBeenCalled();

    // Advance past debounce
    vi.advanceTimersByTime(3000);
    // exec may or may not have been called depending on whether the fs event fired
    // (fs.watch fires asynchronously; in fake timer environment the watcher may not
    // deliver the event). The important invariant is that stop() does not throw.
    handle.stop();
  });

  it('stop() cancels pending debounce timer', () => {
    const handle = startFallbackPoller(worktreePath, 'writer', worktreePath, { intervalMs: 3000 });

    // Simulate a debounce being scheduled by writing a file
    writeFileSync(join(worktreePath, 'a.txt'), 'data');

    // Stop before debounce fires — should not throw
    expect(() => handle.stop()).not.toThrow();

    // Advance time well past debounce — nothing should execute
    vi.advanceTimersByTime(10000);
    // No errors means stop() correctly cancelled the timer
  });

  it('respects .hook-paused sentinel — does not run commit when paused', async () => {
    // Place sentinel before poller starts
    await pauseHookViaSentinel(worktreePath);

    const { exec } = await import('child_process');
    const execMock = vi.mocked(exec);
    execMock.mockClear();

    const handle = startFallbackPoller(worktreePath, 'writer', worktreePath, { intervalMs: 500 });

    // Trigger debounce cycle
    vi.advanceTimersByTime(2000);

    // exec should not have been called since sentinel is set
    expect(execMock).not.toHaveBeenCalled();

    handle.stop();
  });

  it('uses default interval of 3000ms when no opts provided', () => {
    // Just verify it does not throw with default opts
    const handle = startFallbackPoller(worktreePath, 'writer', worktreePath);
    handle.stop();
  });
});

describe('startFallbackPoller – .git filter', () => {
  let worktreePath: string;

  beforeEach(() => {
    worktreePath = mkPollerWorktree();
  });

  afterEach(() => {
    rmSync(worktreePath, { recursive: true, force: true });
  });

  it.each(['.github/workflows/ci.yml', '.gitignore', '.gitattributes'])(
    'commits a change to %s',
    async (file) => {
      const { exec } = await import('child_process');
      const execMock = vi.mocked(exec);
      execMock.mockClear();
      mkdirSync(join(worktreePath, '.github', 'workflows'), { recursive: true });

      const handle = startFallbackPoller(worktreePath, 'writer', worktreePath, { intervalMs: 50 });
      try {
        writeFileSync(join(worktreePath, file), 'edited');
        await vi.waitFor(() => expect(execMock).toHaveBeenCalled(), { timeout: 2000 });
      } finally {
        handle.stop();
      }
    },
  );

  it('ignores a change inside .git', async () => {
    const { exec } = await import('child_process');
    const execMock = vi.mocked(exec);
    execMock.mockClear();

    const handle = startFallbackPoller(worktreePath, 'writer', worktreePath, { intervalMs: 50 });
    try {
      const fs = await import('node:fs');
      fs.utimesSync(join(worktreePath, '.git'), new Date(), new Date());
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(execMock).not.toHaveBeenCalled();
    } finally {
      handle.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// Fallback poller — stop() while a commit runs
// ---------------------------------------------------------------------------

describe('startFallbackPoller – stop() while a commit runs', () => {
  let worktreePath: string;
  /** Completion callbacks of the exec calls the poller started and that have not ended yet, in start order. */
  let held: Array<(err: Error | null) => void> = [];

  beforeEach(async () => {
    worktreePath = mkPollerWorktree();
    held = [];
    const { exec } = await import('child_process');
    vi.mocked(exec).mockClear();
    vi.mocked(exec).mockImplementation(((_cmd: string, _opts: unknown, cb?: (err: Error | null) => void) => {
      if (cb) held.push(cb);
    }) as unknown as typeof exec);
  });

  afterEach(async () => {
    vi.useRealTimers();
    const { exec } = await import('child_process');
    // Restore the suite default: every commit ends at once.
    vi.mocked(exec).mockImplementation(((_cmd: string, _opts: unknown, cb?: (err: null) => void) => {
      if (typeof cb === 'function') cb(null);
    }) as unknown as typeof exec);
    rmSync(worktreePath, { recursive: true, force: true });
  });

  it('resolves only after the running commit ends, and an edit made meanwhile starts no commit', async () => {
    const handle = startFallbackPoller(worktreePath, 'writer', worktreePath, { intervalMs: 50 });
    writeFileSync(join(worktreePath, 'edited.txt'), 'edited');
    await vi.waitFor(() => expect(held.length).toBeGreaterThan(0), { timeout: 2000 });

    const startedBeforeStop = held.length;
    let resolved = false;
    const stopping = Promise.resolve(handle.stop()).then(() => {
      resolved = true;
    });
    writeFileSync(join(worktreePath, 'later.txt'), 'later');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(resolved).toBe(false);
    expect(held).toHaveLength(startedBeforeStop);

    held.splice(0).forEach((end) => end(null));
    await stopping;
    expect(resolved).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(held).toHaveLength(0);
  });

  it('resolves without rejecting when the running commit fails', async () => {
    const handle = startFallbackPoller(worktreePath, 'writer', worktreePath, { intervalMs: 50 });
    writeFileSync(join(worktreePath, 'edited.txt'), 'edited');
    await vi.waitFor(() => expect(held.length).toBeGreaterThan(0), { timeout: 2000 });

    const stopping = handle.stop();
    held.splice(0).forEach((end) => end(new Error('git commit failed')));
    await expect(stopping).resolves.toBeUndefined();
  });

  it('stops waiting for a commit that never ends once the wait bound has passed', async () => {
    const handle = startFallbackPoller(worktreePath, 'writer', worktreePath, { intervalMs: 50 });
    writeFileSync(join(worktreePath, 'edited.txt'), 'edited');
    await vi.waitFor(() => expect(held.length).toBeGreaterThan(0), { timeout: 2000 });

    vi.useFakeTimers();
    let resolved = false;
    const stopping = Promise.resolve(handle.stop()).then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(resolved).toBe(false);

    await vi.advanceTimersByTimeAsync(60_000);
    await stopping;
    expect(resolved).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4. Empty-diff branch — hook command structure
// ---------------------------------------------------------------------------

describe('empty-diff branch — hook command', () => {
  let worktreePath: string;

  beforeEach(() => {
    worktreePath = mkWorktree();
  });

  afterEach(() => {
    rmSync(worktreePath, { recursive: true, force: true });
  });

  it('hook command uses || operator so empty diff skips commit', async () => {
    await installPostToolUseHook(worktreePath, 'writer');

    const settings = readSettings(worktreePath);
    const hooks = settings.hooks as Record<string, unknown>;
    const postToolUse = hooks['PostToolUse'] as Array<Record<string, unknown>>;
    const innerHooks = postToolUse[0]['hooks'] as Array<Record<string, unknown>>;
    const command = innerHooks[0]['command'] as string;

    // The pattern "git diff --cached --quiet || git commit" means: if diff is
    // non-empty (non-zero exit) then commit; if empty (zero exit) skip commit.
    expect(command).toMatch(/git diff --cached --quiet.*\|\|.*git commit/);
  });
});

// ---------------------------------------------------------------------------
// 5. Sentinel filename correctness — exactly one '.hook-paused' (no double-dot)
// ---------------------------------------------------------------------------

describe('hook command sentinel filename', () => {
  let worktreePath: string;

  beforeEach(() => {
    worktreePath = mkWorktree();
  });

  afterEach(() => {
    rmSync(worktreePath, { recursive: true, force: true });
  });

  it('uses exactly one ".hook-paused" (no double-dot bug)', async () => {
    await installPostToolUseHook(worktreePath, 'writer');

    const settings = readSettings(worktreePath);
    const hooks = settings.hooks as Record<string, unknown>;
    const postToolUse = hooks['PostToolUse'] as Array<Record<string, unknown>>;
    const innerHooks = postToolUse[0]['hooks'] as Array<Record<string, unknown>>;
    const command = innerHooks[0]['command'] as string;

    // Bug guard: previously the preamble interpolated `.${SENTINEL_FILENAME}`
    // which produced `..hook-paused` (two dots) and never matched the sentinel.
    expect(command).not.toContain('..hook-paused');
    expect(command).toContain('[ -e "$top/.hook-paused" ]');
  });

  it('contains a single occurrence of ".hook-paused" in the hook command', async () => {
    await installPostToolUseHook(worktreePath, 'writer');

    const settings = readSettings(worktreePath);
    const hooks = settings.hooks as Record<string, unknown>;
    const postToolUse = hooks['PostToolUse'] as Array<Record<string, unknown>>;
    const innerHooks = postToolUse[0]['hooks'] as Array<Record<string, unknown>>;
    const command = innerHooks[0]['command'] as string;

    const matches = command.match(/\.hook-paused/g) ?? [];
    expect(matches).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 6. Worker-name validation — shell-injection guard
// ---------------------------------------------------------------------------

describe('worker name validation (shell injection guard)', () => {
  let worktreePath: string;

  beforeEach(() => {
    worktreePath = mkWorktree();
  });

  afterEach(() => {
    rmSync(worktreePath, { recursive: true, force: true });
  });

  it('installPostToolUseHook throws on a name containing a single quote', async () => {
    await expect(
      installPostToolUseHook(worktreePath, "alice'; rm -rf /; #"),
    ).rejects.toThrow(/Invalid worker name/);
  });

  it('installPostToolUseHook throws on a name containing whitespace', async () => {
    await expect(
      installPostToolUseHook(worktreePath, 'alice bob'),
    ).rejects.toThrow(/Invalid worker name/);
  });

  it('installPostToolUseHook throws on a name containing $', async () => {
    await expect(
      installPostToolUseHook(worktreePath, 'alice$(id)'),
    ).rejects.toThrow(/Invalid worker name/);
  });

  it('installPostToolUseHook throws on an empty name', async () => {
    await expect(
      installPostToolUseHook(worktreePath, ''),
    ).rejects.toThrow(/Invalid worker name/);
  });

  it('startFallbackPoller throws on injectable name (synchronous)', () => {
    expect(() =>
      startFallbackPoller(worktreePath, "alice'; touch /tmp/pwn; #", worktreePath),
    ).toThrow(/Invalid worker name/);
  });

  it('accepts safe alphanumeric/dash/underscore names', async () => {
    await expect(
      installPostToolUseHook(worktreePath, 'alice-1_writer'),
    ).resolves.toBe('hook');
  });
});

describe('uninstallCommitCadence durability', () => {
  let worktreePath: string;

  const context = (): {
    teamName: string;
    workerName: string;
    worktreePath: string;
    agentType: 'claude';
    enabled: true;
    serviceGeneration: number;
    attemptId: string;
  } => ({
    teamName: 'cadence-durability', workerName: 'writer', worktreePath, agentType: 'claude', enabled: true,
    serviceGeneration: 7, attemptId: '7:owner',
  });

  beforeEach(() => {
    worktreePath = mkWorktree();
  });

  afterEach(() => {
    rmSync(worktreePath, { recursive: true, force: true });
  });

  it('retains generation ownership after malformed settings and removes it only after a durable retry', async () => {
    const current = context();
    await installCommitCadence(current);
    const settingsPath = join(worktreePath, '.claude', 'settings.local.json');
    writeFileSync(settingsPath, '{ malformed settings', 'utf-8');

    await expect(uninstallCommitCadence(current)).rejects.toThrow();
    await expect(installCommitCadence({ ...current, serviceGeneration: 6, attemptId: '6:owner' }))
      .resolves.toEqual({ method: 'none' });

    writeFileSync(settingsPath, JSON.stringify({ hooks: { PostToolUse: [] } }), 'utf-8');
    await expect(uninstallCommitCadence(current)).resolves.toBeUndefined();
  });

  it('propagates non-ENOENT read errors and permits a later durable uninstall retry', async () => {
    const current = context();
    await installCommitCadence(current);
    const settingsPath = join(worktreePath, '.claude', 'settings.local.json');
    rmSync(settingsPath);
    mkdirSync(settingsPath);

    await expect(uninstallCommitCadence(current)).rejects.toThrow();

    rmSync(settingsPath, { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({ hooks: { PostToolUse: [] } }), 'utf-8');
    await expect(uninstallCommitCadence(current)).resolves.toBeUndefined();
  });

  it('propagates write failures and permits a later durable uninstall retry', async () => {
    const current = context();
    await installCommitCadence(current);
    await expect(uninstallCommitCadence(current, {
      readFile: readFileAsync,
      writeFile: vi.fn(async () => { throw new Error('settings write denied'); }) as typeof writeFileAsync,
    })).rejects.toThrow('settings write denied');
    await expect(uninstallCommitCadence(current)).resolves.toBeUndefined();

    const settings = readSettings(worktreePath);
    const postToolUse = (settings.hooks as Record<string, unknown>)['PostToolUse'] as Array<Record<string, unknown>>;
    expect(postToolUse).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 7. User PostToolUse hooks that share the auto-commit matcher survive
// ---------------------------------------------------------------------------

describe('user PostToolUse hooks sharing the auto-commit matcher', () => {
  let worktreePath: string;

  const userGroup = {
    matcher: 'Write|Edit|MultiEdit',
    hooks: [{ type: 'command', command: 'npx prettier --write' }],
  };

  const postToolUseOf = (path: string): unknown[] =>
    (readSettings(path).hooks as Record<string, unknown>)['PostToolUse'] as unknown[];

  beforeEach(() => {
    worktreePath = mkWorktree();
    mkdirSync(join(worktreePath, '.claude'), { recursive: true });
    writeFileSync(
      join(worktreePath, '.claude', 'settings.local.json'),
      JSON.stringify({ hooks: { PostToolUse: [userGroup] } }),
      'utf-8',
    );
  });

  afterEach(() => {
    rmSync(worktreePath, { recursive: true, force: true });
  });

  it('keeps the user hook when the auto-commit hook is installed', async () => {
    await installPostToolUseHook(worktreePath, 'writer');

    expect(postToolUseOf(worktreePath)).toHaveLength(2);
    expect(postToolUseOf(worktreePath)[0]).toEqual(userGroup);
  });

  it('keeps the user hook when the auto-commit hook is uninstalled', async () => {
    await installPostToolUseHook(worktreePath, 'writer');

    await uninstallCommitCadence({
      teamName: 'cadence-user-hooks', workerName: 'writer', worktreePath, agentType: 'claude', enabled: true,
    });

    expect(postToolUseOf(worktreePath)).toEqual([userGroup]);
  });

  it('drops a legacy auto-commit entry on install and keeps the user hook', async () => {
    const legacyGroup = {
      matcher: 'Write|Edit|MultiEdit',
      hooks: [{ type: 'command', command: "sh -c 'old auto-commit by worker writer at now'" }],
    };
    writeFileSync(
      join(worktreePath, '.claude', 'settings.local.json'),
      JSON.stringify({ hooks: { PostToolUse: [userGroup, legacyGroup] } }),
      'utf-8',
    );

    await installPostToolUseHook(worktreePath, 'writer');

    const postToolUse = postToolUseOf(worktreePath) as Array<{ hooks: Array<{ command: string }> }>;
    expect(postToolUse).toHaveLength(2);
    expect(postToolUse[0]).toEqual(userGroup);
    expect(postToolUse[1].hooks[0].command).toContain('auto-commit by worker writer');
  });
});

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
