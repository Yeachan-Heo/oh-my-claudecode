/**
 * Tests for idle-nudge module (issue #1047)
 *
 * Coverage:
 * - NudgeTracker: config defaults, delay timing, max count, leader exclusion
 * - isPaneIdle: idle detection via paneLooksReady + !paneHasActiveTask
 * - Nudge summary and totalNudges counter
 * - Scan throttling (5s minimum between scans)
 * - Instance/server authority and guarded delivery accounting
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks — must be set up before importing the module under test
// ---------------------------------------------------------------------------

// Mock tmux-utils so tmux calls don't require a real tmux install
vi.mock('../../cli/tmux-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cli/tmux-utils.js')>();
  return {
    ...actual,
    tmuxExecAsync: vi.fn().mockResolvedValue({ stdout: '', stderr: '' }),
  };
});

// Mock sendToWorker from tmux-session to avoid real tmux calls
vi.mock('../tmux-session.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tmux-session.js')>();
  return {
    ...actual,
    sendToWorker: vi.fn(async () => true),
    captureOwnedTeamPane: vi.fn(async (ownership: { paneId: string }) => actual.captureTeamPane(ownership.paneId)),
    paneLooksReady: actual.paneLooksReady,
    paneHasActiveTask: actual.paneHasActiveTask,
  };
});

import {
  NudgeTracker,
  DEFAULT_NUDGE_CONFIG,
  capturePane,
  isPaneIdle,
  readWaitingForLeader,
  type NudgeAuthority,
} from '../idle-nudge.js';
import type { ProviderStateRecord } from '../provider-state.js';
import {
  sendToWorker,
  captureOwnedTeamPane,
  paneLooksReady,
  paneHasActiveTask,
  type WorkerPaneOwnership,
} from '../tmux-session.js';
import { tmuxExecAsync } from '../../cli/tmux-utils.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mockCaptureOutput(output: string): void {
  vi.mocked(tmuxExecAsync).mockResolvedValue({ stdout: output, stderr: '' });
}

/** Pane content that looks idle (shows prompt, no active task) */
const IDLE_PANE_CONTENT = [
  'some previous output',
  '',
  '> ',
].join('\n');

/** Pane content with an active task running */
const ACTIVE_PANE_CONTENT = [
  'Working on task...',
  '  esc to interrupt',
  '',
].join('\n');

/** Empty pane (just started, not yet ready) */
const EMPTY_PANE_CONTENT = '';

/** A provider state record for one launch attempt, written just now unless overridden. */
function providerState(overrides: Partial<ProviderStateRecord>): ProviderStateRecord {
  return {
    schema_version: 1,
    provider: 'codex',
    source: 'hook',
    launch_attempt_id: 'attempt-1',
    state: 'working',
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

const TEST_TMUX_IDENTITY = {
  socket_path: '/tmp/idle-nudge.sock',
  server_pid: 4242,
  process_started_at: 'darwin:idle-nudge',
} as const;

const TEST_OWNERSHIP: WorkerPaneOwnership = {
  provider: 'tmux',
  providerTarget: 'test-session',
  paneId: '%2',
  splitTarget: '%1',
  leaderPaneId: '%1',
  reservedPaneIds: [],
  source: 'adopted',
  tmuxServerIdentity: TEST_TMUX_IDENTITY,
};

const TEST_AUTHORITY: NudgeAuthority = {
  instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  sessionName: 'test-session',
  provider: 'tmux',
  tmuxServerIdentity: TEST_TMUX_IDENTITY,
  getPaneOwnership: (paneId: string) => ['%2', '%3'].includes(paneId)
    ? { ...TEST_OWNERSHIP, paneId }
    : undefined,
  getProviderLiveness: async () => 'unknown',
  executeNudge: (paneId: string, message: string) =>
    sendToWorker(TEST_AUTHORITY.sessionName, paneId, message, TEST_TMUX_IDENTITY),
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// DEFAULT_NUDGE_CONFIG
// ---------------------------------------------------------------------------

describe('DEFAULT_NUDGE_CONFIG', () => {
  it('has sensible defaults', () => {
    expect(DEFAULT_NUDGE_CONFIG.delayMs).toBe(30_000);
    expect(DEFAULT_NUDGE_CONFIG.maxCount).toBe(3);
    expect(typeof DEFAULT_NUDGE_CONFIG.message).toBe('string');
    expect(DEFAULT_NUDGE_CONFIG.message.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// paneLooksReady / paneHasActiveTask (pure functions, exported from tmux-session)
// ---------------------------------------------------------------------------

describe('idle detection helpers', () => {
  it('paneLooksReady detects prompt characters', () => {
    expect(paneLooksReady('> ')).toBe(true);
    expect(paneLooksReady('some output\n> ')).toBe(true);
    expect(paneLooksReady('Working on task...')).toBe(false);
  });

  it('paneLooksReady treats bootstrapping panes as not ready even with model hints', () => {
    expect(paneLooksReady('model: loading\ngpt-5.3-codex high · 80% left')).toBe(false);
    expect(paneLooksReady('connecting to model...\n❯ ')).toBe(false);
  });

  it('paneHasActiveTask detects active task indicators', () => {
    expect(paneHasActiveTask(ACTIVE_PANE_CONTENT)).toBe(true);
    expect(paneHasActiveTask(IDLE_PANE_CONTENT)).toBe(false);
  });

  it('paneHasActiveTask detects background-count and assistant bullet activity markers', () => {
    expect(paneHasActiveTask('2 background terminal running')).toBe(true);
    expect(paneHasActiveTask('✻ Thinking…')).toBe(true);
    expect(paneHasActiveTask('· Planning next step...')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// capturePane
// ---------------------------------------------------------------------------

describe('capturePane', () => {
  it('returns tmux capture-pane output', async () => {
    vi.useRealTimers();
    mockCaptureOutput('hello world\n');
    const result = await capturePane({ ...TEST_OWNERSHIP, paneId: '%1' });
    expect(result).toBe('hello world\n');
  });

  it('returns empty string on error', async () => {
    vi.useRealTimers();
    vi.mocked(tmuxExecAsync).mockRejectedValue(new Error('tmux not found'));
    const result = await capturePane({ ...TEST_OWNERSHIP, paneId: '%1' });
    expect(result).toBe('');
  });

  it('passes the original custom-server ownership when pane IDs are reused', async () => {
    vi.useRealTimers();
    mockCaptureOutput('custom server pane\n');
    const ownership: WorkerPaneOwnership = {
      ...TEST_OWNERSHIP,
      tmuxServerIdentity: {
        ...TEST_TMUX_IDENTITY,
        socket_path: '/tmp/custom-idle-nudge.sock',
      },
    };

    await capturePane(ownership);

    expect(vi.mocked(captureOwnedTeamPane)).toHaveBeenCalledWith(ownership);
  });
});

// ---------------------------------------------------------------------------
// isPaneIdle
// ---------------------------------------------------------------------------

describe('isPaneIdle', () => {
  it('returns true when pane shows prompt and no active task', async () => {
    vi.useRealTimers();
    mockCaptureOutput(IDLE_PANE_CONTENT);
    expect(await isPaneIdle({ ...TEST_OWNERSHIP, paneId: '%1' })).toBe(true);
  });

  it('returns false when pane has active task', async () => {
    vi.useRealTimers();
    mockCaptureOutput(ACTIVE_PANE_CONTENT);
    expect(await isPaneIdle({ ...TEST_OWNERSHIP, paneId: '%1' })).toBe(false);
  });

  it('returns false when pane is empty', async () => {
    vi.useRealTimers();
    mockCaptureOutput(EMPTY_PANE_CONTENT);
    expect(await isPaneIdle({ ...TEST_OWNERSHIP, paneId: '%1' })).toBe(false);
  });

  it.each([
    ['a Claude files dialog', 'Do you trust the files in this folder?\n❯ No, exit\n  Yes, proceed'],
    ['a directory dialog', 'Do you trust the contents of this directory?\n› 1. Yes, continue\n  2. No, quit'],
    ['the Codex hooks review', 'Hooks need review\n› 3. Continue without trusting\nPress enter to confirm or esc to go back'],
  ])('returns false when the pane is stopped at %s', async (_label, capture) => {
    vi.useRealTimers();
    mockCaptureOutput(capture);
    expect(await isPaneIdle({ ...TEST_OWNERSHIP, paneId: '%1' })).toBe(false);
  });

  it('does not nudge where the checks that send keys would hold back, as with a draft that mentions loading', async () => {
    vi.useRealTimers();
    mockCaptureOutput('› Investigate lazy loading.\ngpt-5.3-codex high · 80% left');
    expect(await isPaneIdle({ ...TEST_OWNERSHIP, paneId: '%1' })).toBe(false);
    mockCaptureOutput('⏺ Fixed the lazy loading regression in src/app.ts and reran the tests.\n❯ ');
    expect(await isPaneIdle({ ...TEST_OWNERSHIP, paneId: '%1' })).toBe(false);
  });

  it.each([
    ['claude', 'Do you trust the files in this folder?\n❯ No, exit\n  Yes, proceed'],
    ['codex', 'Trust this folder?\n› 1. Yes, trust this folder\n  2. No, continue without trust'],
  ] as const)('returns false at the %s trust dialog, read with that provider', async (provider, capture) => {
    vi.useRealTimers();
    mockCaptureOutput(capture);
    expect(await isPaneIdle({ ...TEST_OWNERSHIP, paneId: '%1' }, provider)).toBe(false);
  });

  it('returns false while a startup status line is drawn above the prompt', async () => {
    vi.useRealTimers();
    mockCaptureOutput('⠋ Connecting to MCP servers... (0/3) - Waiting for: playwright, filesystem, github\n│ > Type your message │');
    expect(await isPaneIdle({ ...TEST_OWNERSHIP, paneId: '%1' })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// readWaitingForLeader
// ---------------------------------------------------------------------------

describe('readWaitingForLeader', () => {
  it('reports what the authority reports', async () => {
    expect(await readWaitingForLeader({ isWaitingForLeader: async () => true }, '%2')).toBe(true);
    expect(await readWaitingForLeader({ isWaitingForLeader: async () => false }, '%2')).toBe(false);
  });

  it('counts an authority without the check, or a throwing read, as not waiting', async () => {
    expect(await readWaitingForLeader({}, '%2')).toBe(false);
    expect(await readWaitingForLeader({
      isWaitingForLeader: async () => {
        throw new Error('mailbox unreadable');
      },
    }, '%2')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// NudgeTracker
// ---------------------------------------------------------------------------

describe('NudgeTracker', () => {
  it('uses default config when none provided', () => {
    const tracker = new NudgeTracker();
    expect(tracker.totalNudges).toBe(0);
    expect(tracker.getSummary()).toEqual({});
  });

  it('accepts partial config overrides', () => {
    const tracker = new NudgeTracker({ delayMs: 5000 });
    // Should use 5000 for delay but defaults for maxCount and message
    expect(tracker.totalNudges).toBe(0);
  });

  it('does not nudge before delay has elapsed', async () => {
    mockCaptureOutput(IDLE_PANE_CONTENT);
    const tracker = new NudgeTracker({ delayMs: 10_000 });

    // First call: detects idle, starts timer
    const nudged = await tracker.checkAndNudge(['%2'], '%1', TEST_AUTHORITY);
    expect(nudged).toEqual([]);
    expect(vi.mocked(sendToWorker)).not.toHaveBeenCalled();
  });

  it.each([
    ['a draft that mentions loading', '› Investigate lazy loading.\ngpt-5.3-codex high · 80% left'],
    ['a Claude trust dialog', 'Do you trust the files in this folder?\n❯ No, exit\n  Yes, proceed'],
  ])('sends nothing to a pane showing %s, however long it waits', async (_label, capture) => {
    mockCaptureOutput(capture);
    const tracker = new NudgeTracker({ delayMs: 10_000 });

    await tracker.checkAndNudge(['%2'], '%1', TEST_AUTHORITY);
    vi.advanceTimersByTime(15_000);
    const nudged = await tracker.checkAndNudge(['%2'], '%1', TEST_AUTHORITY);

    expect(nudged).toEqual([]);
    expect(vi.mocked(sendToWorker)).not.toHaveBeenCalled();
  });

  it('reads a Cursor pane with the Cursor patterns and does not nudge it while it works', async () => {
    mockCaptureOutput('❯ \nctrl+c to stop');
    const tracker = new NudgeTracker({ delayMs: 0 });
    const authority: NudgeAuthority = {
      ...TEST_AUTHORITY,
      getWorkerProvider: () => 'cursor',
    };

    vi.advanceTimersByTime(6_000);
    const nudged = await tracker.checkAndNudge(['%2'], '%1', authority);

    expect(nudged).toEqual([]);
    expect(vi.mocked(sendToWorker)).not.toHaveBeenCalled();
  });

  it('nudges a Cursor pane whose arrow input field is empty, only when read with the Cursor provider', async () => {
    mockCaptureOutput('→ ');
    const cursor = new NudgeTracker({ delayMs: 10_000 });
    const withProvider: NudgeAuthority = { ...TEST_AUTHORITY, getWorkerProvider: () => 'cursor' };

    await cursor.checkAndNudge(['%2'], '%1', withProvider);
    vi.advanceTimersByTime(15_000);
    expect(await cursor.checkAndNudge(['%2'], '%1', withProvider)).toEqual(['%2']);

    const withoutProvider = new NudgeTracker({ delayMs: 10_000 });
    await withoutProvider.checkAndNudge(['%2'], '%1', TEST_AUTHORITY);
    vi.advanceTimersByTime(15_000);
    expect(await withoutProvider.checkAndNudge(['%2'], '%1', TEST_AUTHORITY)).toEqual([]);
  });

  it('nudges after delay has elapsed', async () => {
    mockCaptureOutput(IDLE_PANE_CONTENT);
    const tracker = new NudgeTracker({ delayMs: 10_000 });

    // First call at T=0: detects idle, starts timer
    await tracker.checkAndNudge(['%2'], '%1', TEST_AUTHORITY);

    // Advance past delay + scan interval
    vi.advanceTimersByTime(15_000);

    // Second call: delay has elapsed, should nudge
    const nudged = await tracker.checkAndNudge(['%2'], '%1', TEST_AUTHORITY);
    expect(nudged).toEqual(['%2']);
    expect(vi.mocked(sendToWorker)).toHaveBeenCalledWith(
      'test-session',
      '%2',
      DEFAULT_NUDGE_CONFIG.message,
      TEST_TMUX_IDENTITY,
    );
    expect(tracker.totalNudges).toBe(1);
  });

  it('does not nudge a shell prompt left behind by an exited provider', async () => {
    mockCaptureOutput(['$ claude', 'bye', '❯ '].join('\n'));
    const tracker = new NudgeTracker({ delayMs: 10_000 });
    const authority: NudgeAuthority = {
      ...TEST_AUTHORITY,
      getProviderLiveness: async paneId => (paneId === '%2' ? 'dead' : 'unknown'),
    };

    await tracker.checkAndNudge(['%2', '%3'], '%1', authority);
    vi.advanceTimersByTime(15_000);
    const nudged = await tracker.checkAndNudge(['%2', '%3'], '%1', authority);

    expect(nudged).toEqual(['%3']);
    expect(vi.mocked(sendToWorker)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendToWorker)).toHaveBeenCalledWith('test-session', '%3', DEFAULT_NUDGE_CONFIG.message, TEST_TMUX_IDENTITY);
  });

  it('keeps a usage-limit failure from using up the nudge count', async () => {
    // Before getProviderState existed, the first scan nudged this idle pane, so the first assertion fails.
    mockCaptureOutput(IDLE_PANE_CONTENT);
    const tracker = new NudgeTracker({ delayMs: 0, maxCount: 1 });
    let state = providerState({ state: 'failed', reason: 'usage_limit_exceeded' });
    const authority: NudgeAuthority = { ...TEST_AUTHORITY, getProviderState: async () => state };

    vi.advanceTimersByTime(6_000);
    expect(await tracker.checkAndNudge(['%2'], '%1', authority)).toEqual([]);
    expect(vi.mocked(sendToWorker)).not.toHaveBeenCalled();
    expect(tracker.totalNudges).toBe(0);

    // With maxCount 1, a count consumed by the blocked scans would skip this nudge.
    state = providerState({ state: 'failed', reason: 'provider_error' });
    vi.advanceTimersByTime(6_000);
    expect(await tracker.checkAndNudge(['%2'], '%1', authority)).toEqual(['%2']);
    expect(tracker.totalNudges).toBe(1);
  });

  it.each<[string, Partial<ProviderStateRecord>, string]>([
    ['a fresh working record over an open choice dialog', { state: 'working' }, '› 1. Yes\n  2. No'],
    ['a waiting record with a permission reason over an idle prompt', { state: 'waiting', reason: 'permission' }, '> '],
  ])('does not nudge a pane held by %s', async (_label, overrides, capture) => {
    // Before getProviderState existed, these idle-looking screens were nudged on the first scan with delayMs 0.
    mockCaptureOutput(capture);
    const tracker = new NudgeTracker({ delayMs: 0 });
    const authority: NudgeAuthority = {
      ...TEST_AUTHORITY,
      getProviderState: async () => providerState(overrides),
    };

    vi.advanceTimersByTime(6_000);
    expect(await tracker.checkAndNudge(['%2'], '%1', authority)).toEqual([]);
    expect(vi.mocked(sendToWorker)).not.toHaveBeenCalled();
    expect(tracker.totalNudges).toBe(0);
  });

  it('nudges an idle pane whose working record the hook never closed', async () => {
    // Guard: the old code also nudged here, and this keeps the stale-record rule from holding nudges forever.
    mockCaptureOutput(IDLE_PANE_CONTENT);
    const tracker = new NudgeTracker({ delayMs: 0 });
    const authority: NudgeAuthority = {
      ...TEST_AUTHORITY,
      getProviderState: async () => providerState({
        state: 'working',
        updated_at: new Date(Date.now() - 11 * 60_000).toISOString(),
      }),
    };

    vi.advanceTimersByTime(6_000);
    expect(await tracker.checkAndNudge(['%2'], '%1', authority)).toEqual(['%2']);
  });

  it('still nudges an idle pane when reading the provider state throws', async () => {
    // Guard: the old code never read provider state, so it nudged here too; the new read must not stop nudging.
    mockCaptureOutput(IDLE_PANE_CONTENT);
    const tracker = new NudgeTracker({ delayMs: 0 });
    const authority: NudgeAuthority = {
      ...TEST_AUTHORITY,
      getProviderState: async () => {
        throw new Error('provider state unreadable');
      },
    };

    vi.advanceTimersByTime(6_000);
    expect(await tracker.checkAndNudge(['%2'], '%1', authority)).toEqual(['%2']);
    expect(tracker.totalNudges).toBe(1);
  });

  it('sends nothing to an idle worker with an open question to the leader, however long it waits', async () => {
    mockCaptureOutput(IDLE_PANE_CONTENT);
    const tracker = new NudgeTracker({ delayMs: 10_000 });
    const authority: NudgeAuthority = { ...TEST_AUTHORITY, isWaitingForLeader: async () => true };

    vi.advanceTimersByTime(6_000);
    expect(await tracker.checkAndNudge(['%2'], '%1', authority)).toEqual([]);
    vi.advanceTimersByTime(60_000);
    expect(await tracker.checkAndNudge(['%2'], '%1', authority)).toEqual([]);

    expect(vi.mocked(sendToWorker)).not.toHaveBeenCalled();
    expect(tracker.totalNudges).toBe(0);
  });

  it('nudges once, after a full delay, once the question is answered', async () => {
    mockCaptureOutput(IDLE_PANE_CONTENT);
    const tracker = new NudgeTracker({ delayMs: 10_000 });
    let waiting = true;
    const authority: NudgeAuthority = { ...TEST_AUTHORITY, isWaitingForLeader: async () => waiting };

    vi.advanceTimersByTime(6_000);
    expect(await tracker.checkAndNudge(['%2'], '%1', authority)).toEqual([]);
    vi.advanceTimersByTime(60_000);
    expect(await tracker.checkAndNudge(['%2'], '%1', authority)).toEqual([]);
    expect(vi.mocked(sendToWorker)).not.toHaveBeenCalled();

    waiting = false;
    vi.advanceTimersByTime(6_000);
    expect(await tracker.checkAndNudge(['%2'], '%1', authority)).toEqual([]);
    vi.advanceTimersByTime(11_000);
    expect(await tracker.checkAndNudge(['%2'], '%1', authority)).toEqual(['%2']);

    expect(vi.mocked(sendToWorker)).toHaveBeenCalledTimes(1);
    expect(tracker.totalNudges).toBe(1);
  });

  it('still nudges an idle worker when reading the open question throws', async () => {
    mockCaptureOutput(IDLE_PANE_CONTENT);
    const tracker = new NudgeTracker({ delayMs: 0 });
    const authority: NudgeAuthority = {
      ...TEST_AUTHORITY,
      isWaitingForLeader: async () => {
        throw new Error('mailbox unreadable');
      },
    };

    vi.advanceTimersByTime(6_000);
    expect(await tracker.checkAndNudge(['%2'], '%1', authority)).toEqual(['%2']);
    expect(tracker.totalNudges).toBe(1);
  });

  it('uses custom nudge message', async () => {
    mockCaptureOutput(IDLE_PANE_CONTENT);
    const customMessage = 'Hey, keep going!';
    const tracker = new NudgeTracker({ delayMs: 1000, message: customMessage });

    await tracker.checkAndNudge(['%2'], '%1', TEST_AUTHORITY);
    vi.advanceTimersByTime(6_000);
    await tracker.checkAndNudge(['%2'], '%1', TEST_AUTHORITY);

    expect(vi.mocked(sendToWorker)).toHaveBeenCalledWith(
      'test-session',
      '%2',
      customMessage,
      TEST_TMUX_IDENTITY,
    );
  });

  it('never nudges the leader pane', async () => {
    mockCaptureOutput(IDLE_PANE_CONTENT);
    const tracker = new NudgeTracker({ delayMs: 0 });

    // Advance past scan interval
    vi.advanceTimersByTime(6_000);

    const nudged = await tracker.checkAndNudge(['%1', '%2'], '%1', TEST_AUTHORITY);
    // %1 is the leader — should not be nudged
    expect(nudged).toEqual(['%2']);
    expect(vi.mocked(sendToWorker)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendToWorker)).toHaveBeenCalledWith(
      'test-session',
      '%2',
      expect.any(String),
      TEST_TMUX_IDENTITY,
    );
  });

  it('respects maxCount limit', async () => {
    mockCaptureOutput(IDLE_PANE_CONTENT);
    const tracker = new NudgeTracker({ delayMs: 0, maxCount: 2 });

    // Nudge 1
    vi.advanceTimersByTime(6_000);
    await tracker.checkAndNudge(['%2'], '%1', TEST_AUTHORITY);
    expect(tracker.totalNudges).toBe(1);

    // Nudge 2
    vi.advanceTimersByTime(6_000);
    await tracker.checkAndNudge(['%2'], '%1', TEST_AUTHORITY);
    expect(tracker.totalNudges).toBe(2);

    // Nudge 3 — should be blocked by maxCount=2
    vi.advanceTimersByTime(6_000);
    const nudged = await tracker.checkAndNudge(['%2'], '%1', TEST_AUTHORITY);
    expect(nudged).toEqual([]);
    expect(tracker.totalNudges).toBe(2);
  });

  it('resets idle timer when pane becomes active', async () => {
    const tracker = new NudgeTracker({ delayMs: 5_000 });

    // T=0: idle
    mockCaptureOutput(IDLE_PANE_CONTENT);
    await tracker.checkAndNudge(['%2'], '%1', TEST_AUTHORITY);

    // T=3s: pane becomes active — resets timer
    vi.advanceTimersByTime(6_000);
    mockCaptureOutput(ACTIVE_PANE_CONTENT);
    await tracker.checkAndNudge(['%2'], '%1', TEST_AUTHORITY);

    // T=6s: idle again — timer restarts from here
    vi.advanceTimersByTime(6_000);
    mockCaptureOutput(IDLE_PANE_CONTENT);
    await tracker.checkAndNudge(['%2'], '%1', TEST_AUTHORITY);

    // T=9s: only 3s since idle restart — should NOT nudge
    vi.advanceTimersByTime(3_000);
    const nudged = await tracker.checkAndNudge(['%2'], '%1', TEST_AUTHORITY);
    expect(nudged).toEqual([]);
    expect(tracker.totalNudges).toBe(0);
  });

  it('throttles scans to minimum interval', async () => {
    mockCaptureOutput(IDLE_PANE_CONTENT);
    const tracker = new NudgeTracker({ delayMs: 0 });

    // First call runs (scan interval starts at 0)
    const first = await tracker.checkAndNudge(['%2'], '%1', TEST_AUTHORITY);
    expect(first).toEqual(['%2']);

    // Immediate second call — throttled (< 5s scan interval)
    const second = await tracker.checkAndNudge(['%2'], '%1', TEST_AUTHORITY);
    expect(second).toEqual([]);
  });

  it('getSummary returns nudge counts per pane', async () => {
    mockCaptureOutput(IDLE_PANE_CONTENT);
    const tracker = new NudgeTracker({ delayMs: 0 });

    vi.advanceTimersByTime(6_000);
    await tracker.checkAndNudge(['%2', '%3'], '%1', TEST_AUTHORITY);

    const summary = tracker.getSummary();
    expect(summary['%2']).toEqual({ nudgeCount: 1, lastNudgeAt: expect.any(Number) });
    expect(summary['%3']).toEqual({ nudgeCount: 1, lastNudgeAt: expect.any(Number) });
  });

  it('handles sendToWorker failure gracefully', async () => {
    mockCaptureOutput(IDLE_PANE_CONTENT);
    vi.mocked(sendToWorker).mockResolvedValueOnce(false);
    const tracker = new NudgeTracker({ delayMs: 0 });

    vi.advanceTimersByTime(6_000);
    const nudged = await tracker.checkAndNudge(['%2'], '%1', TEST_AUTHORITY);
    // sendToWorker returned false — pane should not be counted as nudged
    expect(nudged).toEqual([]);
    expect(tracker.totalNudges).toBe(0);
  });

  it('does not deliver or count a tmux nudge without the original server identity', async () => {
    mockCaptureOutput(IDLE_PANE_CONTENT);
    const tracker = new NudgeTracker({ delayMs: 0 });

    vi.advanceTimersByTime(6_000);
    const nudged = await tracker.checkAndNudge(['%2'], '%1', {
      ...TEST_AUTHORITY,
      tmuxServerIdentity: undefined,
    });

    expect(nudged).toEqual([]);
    expect(vi.mocked(sendToWorker)).not.toHaveBeenCalled();
    expect(tracker.totalNudges).toBe(0);
  });

  it('does not fall back to ambient capture when pane ownership is missing', async () => {
    mockCaptureOutput(IDLE_PANE_CONTENT);
    const tracker = new NudgeTracker({ delayMs: 0 });
    const authority: NudgeAuthority = {
      ...TEST_AUTHORITY,
      getPaneOwnership: () => undefined,
    };

    vi.advanceTimersByTime(6_000);
    const nudged = await tracker.checkAndNudge(['%2'], '%1', authority);

    expect(nudged).toEqual([]);
    expect(vi.mocked(captureOwnedTeamPane)).not.toHaveBeenCalled();
    expect(vi.mocked(sendToWorker)).not.toHaveBeenCalled();
    expect(tracker.totalNudges).toBe(0);
  });

  it('does not send input when final lifecycle authority is lost', async () => {
    mockCaptureOutput(IDLE_PANE_CONTENT);
    const executeNudge = vi.fn(async () => false);
    const tracker = new NudgeTracker({ delayMs: 0 });

    vi.advanceTimersByTime(6_000);
    const nudged = await tracker.checkAndNudge(['%2'], '%1', {
      ...TEST_AUTHORITY,
      executeNudge,
    });

    expect(nudged).toEqual([]);
    expect(executeNudge).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendToWorker)).not.toHaveBeenCalled();
    expect(tracker.totalNudges).toBe(0);
  });

  it('allows CMUX with instance identity but without a fabricated tmux identity', async () => {
    mockCaptureOutput(IDLE_PANE_CONTENT);
    const tracker = new NudgeTracker({ delayMs: 0 });
    const authority: NudgeAuthority = {
      instanceId: TEST_AUTHORITY.instanceId,
      sessionName: 'cmux:workspace',
      provider: 'cmux',
      getPaneOwnership: (paneId: string) => paneId === '%2'
        ? { ...TEST_OWNERSHIP, provider: 'cmux', providerTarget: 'cmux:workspace', tmuxServerIdentity: undefined }
        : undefined,
      getProviderLiveness: TEST_AUTHORITY.getProviderLiveness,
      executeNudge: (paneId: string, message: string) =>
        sendToWorker('cmux:workspace', paneId, message),
    };

    vi.advanceTimersByTime(6_000);
    const nudged = await tracker.checkAndNudge(['%2'], '%1', authority);

    expect(nudged).toEqual(['%2']);
    expect(vi.mocked(sendToWorker)).toHaveBeenCalledWith(
      'cmux:workspace',
      '%2',
      DEFAULT_NUDGE_CONFIG.message,
    );
  });

  it('allows HERDR with instance identity but without a tmux identity', async () => {
    mockCaptureOutput(IDLE_PANE_CONTENT);
    const tracker = new NudgeTracker({ delayMs: 0 });
    const authority: NudgeAuthority = {
      instanceId: TEST_AUTHORITY.instanceId,
      sessionName: 'herdr-workspace',
      provider: 'herdr',
      getPaneOwnership: (paneId: string) => paneId === '%2'
        ? { ...TEST_OWNERSHIP, provider: 'herdr', providerTarget: 'herdr-workspace', tmuxServerIdentity: undefined }
        : undefined,
      getProviderLiveness: TEST_AUTHORITY.getProviderLiveness,
      executeNudge: (paneId: string, message: string) =>
        sendToWorker('herdr-workspace', paneId, message),
    };

    vi.advanceTimersByTime(6_000);
    const nudged = await tracker.checkAndNudge(['%2'], '%1', authority);

    expect(nudged).toEqual(['%2']);
    expect(vi.mocked(sendToWorker)).toHaveBeenCalledWith(
      'herdr-workspace',
      '%2',
      DEFAULT_NUDGE_CONFIG.message,
    );
  });

  it('does not nudge HERDR when pane ownership carries a tmux identity', async () => {
    mockCaptureOutput(IDLE_PANE_CONTENT);
    const tracker = new NudgeTracker({ delayMs: 0 });
    const authority: NudgeAuthority = {
      instanceId: TEST_AUTHORITY.instanceId,
      sessionName: 'herdr-workspace',
      provider: 'herdr',
      getPaneOwnership: (paneId: string) => paneId === '%2'
        ? { ...TEST_OWNERSHIP, provider: 'herdr', providerTarget: 'herdr-workspace' }
        : undefined,
      getProviderLiveness: TEST_AUTHORITY.getProviderLiveness,
      executeNudge: (paneId: string, message: string) =>
        sendToWorker('herdr-workspace', paneId, message),
    };

    vi.advanceTimersByTime(6_000);
    const nudged = await tracker.checkAndNudge(['%2'], '%1', authority);

    expect(nudged).toEqual([]);
    expect(vi.mocked(sendToWorker)).not.toHaveBeenCalled();
  });

  it('handles multiple panes independently', async () => {
    const tracker = new NudgeTracker({ delayMs: 0, maxCount: 1 });

    // %2 is idle, %3 is active
    vi.mocked(tmuxExecAsync).mockImplementation(async (args: string[]) => {
      if (args[0] === 'capture-pane') {
        const paneId = args[2];
        if (paneId === '%2') return { stdout: IDLE_PANE_CONTENT, stderr: '' };
        if (paneId === '%3') return { stdout: ACTIVE_PANE_CONTENT, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    vi.advanceTimersByTime(6_000);
    const nudged = await tracker.checkAndNudge(['%2', '%3'], '%1', TEST_AUTHORITY);
    expect(nudged).toEqual(['%2']); // only %2 was idle
    expect(tracker.totalNudges).toBe(1);
  });
});
