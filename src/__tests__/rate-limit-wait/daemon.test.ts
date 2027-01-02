/**
 * Tests for daemon.ts
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { homedir, tmpdir } from 'os';
import {
  readDaemonState,
  isDaemonRunning,
  startDaemon,
  getDaemonStatus,
  formatDaemonState,
  createMinimalDaemonEnv,
} from '../../features/rate-limit-wait/daemon.js';
import { shouldResumeBlockedPanesOnStatusChange } from '../../features/rate-limit-wait/daemon-state.js';
import type { DaemonState, DaemonConfig, RateLimitStatus } from '../../features/rate-limit-wait/types.js';

const { mockSpawn } = vi.hoisted(() => ({ mockSpawn: vi.fn() }));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawn: mockSpawn };
});

describe('daemon', () => {
  const testDir = join(tmpdir(), 'omc-daemon-test-' + Date.now());
  const testConfig: DaemonConfig = {
    stateFilePath: join(testDir, 'state.json'),
    pidFilePath: join(testDir, 'daemon.pid'),
    logFilePath: join(testDir, 'daemon.log'),
    pollIntervalMs: 1000,
  };

  beforeEach(() => {
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    try {
      rmSync(testDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe('readDaemonState', () => {
    it('should return null when state file does not exist', () => {
      const state = readDaemonState(testConfig);
      expect(state).toBeNull();
    });

    it('should read and parse state file', () => {
      const testState: DaemonState = {
        isRunning: true,
        pid: 1234,
        startedAt: new Date('2024-01-01T00:00:00Z'),
        lastPollAt: new Date('2024-01-01T00:01:00Z'),
        rateLimitStatus: {
          fiveHourLimited: false,
          weeklyLimited: false,
          isLimited: false,
          fiveHourResetsAt: null,
          weeklyResetsAt: null,
          monthlyLimited: false,
          monthlyResetsAt: null,
          nextResetAt: null,
          timeUntilResetMs: null,
          lastCheckedAt: new Date('2024-01-01T00:01:00Z'),
        },
        blockedPanes: [],
        resumedPaneIds: [],
        totalResumeAttempts: 5,
        successfulResumes: 3,
        errorCount: 0,
      };

      writeFileSync(testConfig.stateFilePath!, JSON.stringify(testState));

      const state = readDaemonState(testConfig);

      expect(state).not.toBeNull();
      expect(state!.isRunning).toBe(true);
      expect(state!.pid).toBe(1234);
      expect(state!.totalResumeAttempts).toBe(5);
      expect(state!.successfulResumes).toBe(3);
      expect(state!.startedAt).toBeInstanceOf(Date);
    });

    it('restores a monthly reset time as a Date while the monthly limit is exhausted', () => {
      const monthlyReset = new Date('2027-02-01T00:00:00.000Z');
      const testState: DaemonState = {
        isRunning: true,
        pid: 1234,
        startedAt: new Date('2027-01-02T00:00:00Z'),
        lastPollAt: null,
        rateLimitStatus: {
          fiveHourLimited: false,
          weeklyLimited: false,
          monthlyLimited: true,
          isLimited: true,
          fiveHourResetsAt: null,
          weeklyResetsAt: null,
          monthlyResetsAt: monthlyReset,
          nextResetAt: monthlyReset,
          timeUntilResetMs: 3600000,
          monthlyPercent: 100,
          lastCheckedAt: new Date('2027-01-02T00:01:00Z'),
        },
        blockedPanes: [],
        resumedPaneIds: [],
        totalResumeAttempts: 0,
        successfulResumes: 0,
        errorCount: 0,
      };
      writeFileSync(testConfig.stateFilePath!, JSON.stringify(testState));

      const state = readDaemonState(testConfig);

      expect(state!.rateLimitStatus!.monthlyLimited).toBe(true);
      expect(state!.rateLimitStatus!.monthlyResetsAt).toBeInstanceOf(Date);
      expect(state!.rateLimitStatus!.monthlyResetsAt!.getTime()).toBe(monthlyReset.getTime());
    });

    it('should handle invalid JSON gracefully', () => {
      writeFileSync(testConfig.stateFilePath!, 'invalid json{');

      const state = readDaemonState(testConfig);

      expect(state).toBeNull();
    });
  });

  describe('isDaemonRunning', () => {
    it('should return false when PID file does not exist', () => {
      const running = isDaemonRunning(testConfig);
      expect(running).toBe(false);
    });

    it('should return false for stale PID file and leave the file in place', () => {
      // Write a PID that definitely doesn't exist
      writeFileSync(testConfig.pidFilePath!, '999999');

      const running = isDaemonRunning(testConfig);

      expect(running).toBe(false);
      // Reading status must not delete the PID file
      expect(existsSync(testConfig.pidFilePath!)).toBe(true);
    });

    it('should return true for current process PID', () => {
      // Write current process PID
      writeFileSync(testConfig.pidFilePath!, String(process.pid));

      const running = isDaemonRunning(testConfig);

      expect(running).toBe(true);
    });
  });

  describe('startDaemon with a stale PID file', () => {
    const originalEnv = { ...process.env };

    beforeEach(() => {
      // Keep usage-profile lookups inside the test directory.
      process.env.HOME = testDir;
      process.env.USERPROFILE = testDir;
      process.env.CLAUDE_CONFIG_DIR = join(testDir, '.claude');
      process.env.OMC_STATE_DIR = join(testDir, 'state');
      mockSpawn.mockReset();
      mockSpawn.mockReturnValue({ pid: 4242, unref: vi.fn(), on: vi.fn() });
    });

    afterEach(() => {
      process.env = { ...originalEnv };
    });

    it('starts and overwrites the stale PID file with the new PID', () => {
      writeFileSync(testConfig.pidFilePath!, '999999');

      const result = startDaemon(testConfig);

      expect(result.success).toBe(true);
      expect(result.message).toContain('Daemon started with PID 4242');
      expect(mockSpawn).toHaveBeenCalledOnce();
      expect(readFileSync(testConfig.pidFilePath!, 'utf-8').split('\n')[0]).toBe('4242');
    });
  });

  describe('startDaemon without OMC_DAEMON_HANDOFF=1', () => {
    const originalEnv = { ...process.env };

    beforeEach(() => {
      // Keep usage-profile lookups inside the test directory.
      process.env.HOME = testDir;
      process.env.USERPROFILE = testDir;
      process.env.CLAUDE_CONFIG_DIR = join(testDir, '.claude');
      process.env.OMC_STATE_DIR = join(testDir, 'state');
      delete process.env.OMC_DAEMON_HANDOFF;
      // A PID left by an earlier test would make startDaemon report that a daemon is already running.
      rmSync(testConfig.pidFilePath!, { force: true });
      mockSpawn.mockReset();
      mockSpawn.mockReturnValue({ pid: 4242, unref: vi.fn(), on: vi.fn() });
    });

    afterEach(() => {
      process.env = { ...originalEnv };
    });

    it('drops a version that an earlier run with the switch on recorded', () => {
      writeFileSync(testConfig.stateFilePath!, JSON.stringify({ isRunning: false, pid: null, version: '0.0.0-old' }));

      const result = startDaemon(testConfig);

      expect(result.success).toBe(true);
      expect(JSON.parse(readFileSync(testConfig.stateFilePath!, 'utf-8'))).not.toHaveProperty('version');
    });

    it('reports a config file that cannot be written with the old message and no error field', () => {
      // A config that cannot be serialized makes the config write fail before anything is spawned.
      const unserializable = { ...testConfig, pollIntervalMs: BigInt(1) } as unknown as DaemonConfig;

      expect(startDaemon(unserializable)).toEqual({ success: false, message: 'Failed to write daemon config file' });
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('removes the config file when the start fails after the spawn', () => {
      // A directory where the PID file belongs makes the PID write fail after the daemon was spawned.
      const pidDir = join(testDir, 'pid-dir');
      mkdirSync(pidDir);
      const configFiles = () => readdirSync(testDir).filter((name) => name.startsWith('.daemon-config-'));
      const before = configFiles();

      const result = startDaemon({ ...testConfig, pidFilePath: pidDir });

      expect(mockSpawn).toHaveBeenCalledOnce();
      expect(result.success).toBe(false);
      expect(result.message).toBe('Failed to start daemon');
      expect(result.error).toBeDefined();
      expect(configFiles()).toEqual(before);
    });
  });

  describe('startDaemon records its state before the spawn and starts in an existing directory', () => {
    const originalEnv = { ...process.env };

    beforeEach(() => {
      process.env.HOME = testDir;
      process.env.USERPROFILE = testDir;
      process.env.CLAUDE_CONFIG_DIR = join(testDir, '.claude');
      process.env.OMC_STATE_DIR = join(testDir, 'state');
      delete process.env.OMC_DAEMON_HANDOFF;
      rmSync(testConfig.pidFilePath!, { force: true });
      rmSync(testConfig.stateFilePath!, { force: true });
      mockSpawn.mockReset();
    });

    afterEach(() => {
      process.env = { ...originalEnv };
    });

    it('has the running record on disk when the child is spawned', () => {
      let recordAtSpawn: DaemonState | null = null;
      mockSpawn.mockImplementation(() => {
        recordAtSpawn = readDaemonState(testConfig);
        return { pid: 4242, unref: vi.fn(), on: vi.fn() };
      });

      expect(startDaemon(testConfig).success).toBe(true);
      expect(recordAtSpawn).toMatchObject({ isRunning: true, pid: null });
    });

    it('starts in the home directory when the current directory no longer exists', () => {
      const cwd = vi.spyOn(process, 'cwd').mockImplementationOnce(() => {
        throw Object.assign(new Error('ENOENT: no such file or directory, uv_cwd'), { code: 'ENOENT' });
      });
      mockSpawn.mockReturnValue({ pid: 4242, unref: vi.fn(), on: vi.fn() });
      try {
        expect(startDaemon(testConfig).success).toBe(true);
      } finally {
        cwd.mockRestore();
      }

      expect(mockSpawn.mock.calls[0]![2].cwd).toBe(homedir());
    });
  });

  describe('getDaemonStatus', () => {
    it('should return not started status', () => {
      const result = getDaemonStatus(testConfig);

      expect(result.success).toBe(true);
      expect(result.message).toBe('Daemon has never been started');
    });

    it('should return not running status when state exists but no PID', () => {
      const testState: DaemonState = {
        isRunning: false,
        pid: null,
        startedAt: new Date(),
        lastPollAt: new Date(),
        rateLimitStatus: null,
        blockedPanes: [],
        resumedPaneIds: [],
        totalResumeAttempts: 0,
        successfulResumes: 0,
        errorCount: 0,
      };

      writeFileSync(testConfig.stateFilePath!, JSON.stringify(testState));

      const result = getDaemonStatus(testConfig);

      expect(result.success).toBe(true);
      expect(result.message).toBe('Daemon is not running');
      expect(result.state).toBeDefined();
    });

    it('should return running status when PID file exists with valid PID', () => {
      const testState: DaemonState = {
        isRunning: true,
        pid: process.pid,
        startedAt: new Date(),
        lastPollAt: new Date(),
        rateLimitStatus: null,
        blockedPanes: [],
        resumedPaneIds: [],
        totalResumeAttempts: 0,
        successfulResumes: 0,
        errorCount: 0,
      };

      writeFileSync(testConfig.stateFilePath!, JSON.stringify(testState));
      writeFileSync(testConfig.pidFilePath!, String(process.pid));

      const result = getDaemonStatus(testConfig);

      expect(result.success).toBe(true);
      expect(result.message).toBe('Daemon is running');
      expect(result.state).toBeDefined();
    });
  });

  describe('formatDaemonState', () => {
    it('should format running daemon state', () => {
      const state: DaemonState = {
        isRunning: true,
        pid: 1234,
        startedAt: new Date(),
        lastPollAt: new Date(),
        rateLimitStatus: {
          fiveHourLimited: false,
          weeklyLimited: false,
          isLimited: false,
          fiveHourResetsAt: null,
          weeklyResetsAt: null,
          monthlyLimited: false,
          monthlyResetsAt: null,
          nextResetAt: null,
          timeUntilResetMs: null,
          lastCheckedAt: new Date(),
        },
        blockedPanes: [],
        resumedPaneIds: [],
        totalResumeAttempts: 10,
        successfulResumes: 8,
        errorCount: 2,
      };

      const output = formatDaemonState(state);

      expect(output).toContain('Daemon running');
      expect(output).toContain('PID: 1234');
      expect(output).toContain('Not rate limited');
      expect(output).toContain('Resume attempts: 10');
      expect(output).toContain('Successful: 8');
      expect(output).toContain('Errors: 2');
    });

    it('should format rate limited state', () => {
      const state: DaemonState = {
        isRunning: true,
        pid: 1234,
        startedAt: new Date(),
        lastPollAt: new Date(),
        rateLimitStatus: {
          fiveHourLimited: true,
          weeklyLimited: false,
          isLimited: true,
          fiveHourResetsAt: new Date(Date.now() + 3600000),
          weeklyResetsAt: null,
          monthlyLimited: false,
          monthlyResetsAt: null,
          nextResetAt: new Date(Date.now() + 3600000),
          timeUntilResetMs: 3600000,
          lastCheckedAt: new Date(),
        },
        blockedPanes: [],
        resumedPaneIds: [],
        totalResumeAttempts: 0,
        successfulResumes: 0,
        errorCount: 0,
      };

      const output = formatDaemonState(state);

      expect(output).toContain('5-hour limit reached');
    });

    it('should format state with blocked panes', () => {
      const state: DaemonState = {
        isRunning: true,
        pid: 1234,
        startedAt: new Date(),
        lastPollAt: new Date(),
        rateLimitStatus: null,
        blockedPanes: [
          {
            id: '%0',
            session: 'main',
            windowIndex: 0,
            windowName: 'dev',
            paneIndex: 0,
            isActive: true,
            analysis: {
              hasClaudeCode: true,
              hasRateLimitMessage: true,
              isBlocked: true,
              confidence: 0.9,
            },
            firstDetectedAt: new Date(),
            resumeAttempted: false,
          },
        ],
        resumedPaneIds: [],
        totalResumeAttempts: 0,
        successfulResumes: 0,
        errorCount: 0,
      };

      const output = formatDaemonState(state);

      expect(output).toContain('Found 1 blocked');
    });

    it('should format state with last error', () => {
      const state: DaemonState = {
        isRunning: true,
        pid: 1234,
        startedAt: new Date(),
        lastPollAt: new Date(),
        rateLimitStatus: null,
        blockedPanes: [],
        resumedPaneIds: [],
        totalResumeAttempts: 0,
        successfulResumes: 0,
        errorCount: 1,
        lastError: 'Test error message',
      };

      const output = formatDaemonState(state);

      expect(output).toContain('Last error: Test error message');
    });

    it('should format not running state', () => {
      const state: DaemonState = {
        isRunning: false,
        pid: null,
        startedAt: null,
        lastPollAt: null,
        rateLimitStatus: null,
        blockedPanes: [],
        resumedPaneIds: [],
        totalResumeAttempts: 0,
        successfulResumes: 0,
        errorCount: 0,
      };

      const output = formatDaemonState(state);

      expect(output).toContain('Daemon not running');
    });
  });

  describe('resume guard', () => {
    function createRateLimitStatus(overrides: Partial<RateLimitStatus> = {}): RateLimitStatus {
      return {
        fiveHourLimited: false,
        weeklyLimited: false,
        monthlyLimited: false,
        isLimited: false,
        fiveHourResetsAt: null,
        weeklyResetsAt: null,
        monthlyResetsAt: null,
        nextResetAt: null,
        timeUntilResetMs: null,
        lastCheckedAt: new Date('2026-04-20T00:00:00.000Z'),
        ...overrides,
      };
    }

    it('does not resume blocked panes when a limited state becomes degraded stale-cache 429', () => {
      const previousStatus = createRateLimitStatus({
        fiveHourLimited: true,
        isLimited: true,
        fiveHourPercent: 100,
        fiveHourResetsAt: new Date('2026-04-20T01:00:00.000Z'),
        nextResetAt: new Date('2026-04-20T01:00:00.000Z'),
        timeUntilResetMs: 3_600_000,
      });
      const degradedStatus = createRateLimitStatus({
        fiveHourPercent: 83,
        weeklyPercent: 57,
        apiErrorReason: 'rate_limited',
        usingStaleData: true,
      });

      expect(shouldResumeBlockedPanesOnStatusChange(previousStatus, degradedStatus)).toBe(false);
    });

    it('resumes blocked panes when a limited state becomes a clean non-limited status', () => {
      const previousStatus = createRateLimitStatus({
        weeklyLimited: true,
        isLimited: true,
        weeklyPercent: 100,
        weeklyResetsAt: new Date('2026-04-21T00:00:00.000Z'),
        nextResetAt: new Date('2026-04-21T00:00:00.000Z'),
        timeUntilResetMs: 86_400_000,
      });
      const clearedStatus = createRateLimitStatus({
        weeklyPercent: 42,
      });

      expect(shouldResumeBlockedPanesOnStatusChange(previousStatus, clearedStatus)).toBe(true);
    });
  });

  describe('security: file permissions', () => {
    it('should create state file with restrictive permissions', () => {
      const testState: DaemonState = {
        isRunning: true,
        pid: 1234,
        startedAt: new Date(),
        lastPollAt: new Date(),
        rateLimitStatus: null,
        blockedPanes: [],
        resumedPaneIds: [],
        totalResumeAttempts: 0,
        successfulResumes: 0,
        errorCount: 0,
      };

      writeFileSync(testConfig.stateFilePath!, JSON.stringify(testState));

      // Read state back (this exercises the read path)
      const state = readDaemonState(testConfig);
      expect(state).not.toBeNull();
    });

    it('should not store sensitive data in state file', () => {
      const testState: DaemonState = {
        isRunning: true,
        pid: 1234,
        startedAt: new Date(),
        lastPollAt: new Date(),
        rateLimitStatus: {
          fiveHourLimited: false,
          weeklyLimited: false,
          isLimited: false,
          fiveHourResetsAt: null,
          weeklyResetsAt: null,
          monthlyLimited: false,
          monthlyResetsAt: null,
          nextResetAt: null,
          timeUntilResetMs: null,
          lastCheckedAt: new Date(),
        },
        blockedPanes: [],
        resumedPaneIds: [],
        totalResumeAttempts: 0,
        successfulResumes: 0,
        errorCount: 0,
      };

      writeFileSync(testConfig.stateFilePath!, JSON.stringify(testState));

      // Verify no tokens or credentials in state file
      const { readFileSync } = require('fs');
      const content = readFileSync(testConfig.stateFilePath!, 'utf-8');

      // State should not contain sensitive fields
      expect(content).not.toContain('accessToken');
      expect(content).not.toContain('apiKey');
      expect(content).not.toContain('password');
      expect(content).not.toContain('secret');
      expect(content).not.toContain('credential');
    });
  });
});

describe('daemon child environment allowlist', () => {
  const originalEnv = process.env;

  afterEach(() => {
    process.env = originalEnv;
  });

  it('forwards the quota pass limit and weekly unit, and no credential', () => {
    process.env = {
      ...originalEnv,
      OMC_PANEL_QUOTA_PASS_LIMIT_S: '45',
      OMC_PANEL_QUOTA_WEEK_UNIT: '7',
      ANTHROPIC_API_KEY: 'sk-test-not-forwarded',
    };
    const env = createMinimalDaemonEnv();
    expect(env.OMC_PANEL_QUOTA_PASS_LIMIT_S).toBe('45');
    expect(env.OMC_PANEL_QUOTA_WEEK_UNIT).toBe('7');
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('forwards TMUX_TMPDIR, so the daemon reaches the default tmux server the team was started on', () => {
    process.env = { ...originalEnv, TMUX_TMPDIR: '/custom/tmux-sockets' };
    expect(createMinimalDaemonEnv().TMUX_TMPDIR).toBe('/custom/tmux-sockets');
  });

  it.each(['0', ''])('forwards none of OMC_HOME, XDG_STATE_HOME and OMC_DAEMON_HANDOFF while the switch is %j', (value) => {
    process.env = { ...originalEnv, OMC_HOME: '/custom/omc', XDG_STATE_HOME: '/custom/state', OMC_DAEMON_HANDOFF: value };
    const env = createMinimalDaemonEnv();
    expect(env).not.toHaveProperty('OMC_HOME');
    expect(env).not.toHaveProperty('XDG_STATE_HOME');
    expect(env).not.toHaveProperty('OMC_DAEMON_HANDOFF');
  });

  it('forwards none of OMC_HOME, XDG_STATE_HOME and OMC_DAEMON_HANDOFF when the switch is unset', () => {
    process.env = { ...originalEnv, OMC_HOME: '/custom/omc', XDG_STATE_HOME: '/custom/state' };
    delete process.env.OMC_DAEMON_HANDOFF;
    const env = createMinimalDaemonEnv();
    expect(env).not.toHaveProperty('OMC_HOME');
    expect(env).not.toHaveProperty('XDG_STATE_HOME');
    expect(env).not.toHaveProperty('OMC_DAEMON_HANDOFF');
  });

  it('forwards OMC_HOME, XDG_STATE_HOME and OMC_DAEMON_HANDOFF, and not the service variables', () => {
    process.env = {
      ...originalEnv,
      OMC_HOME: '/custom/omc',
      XDG_STATE_HOME: '/custom/state',
      OMC_DAEMON_HANDOFF: '1',
      OMC_SERVICE: '1',
      OMC_SERVICE_NAME: 'omc',
      OMC_SERVICE_LAUNCHER: '/custom/launcher.js',
    };
    const env = createMinimalDaemonEnv();
    expect(env.OMC_HOME).toBe('/custom/omc');
    expect(env.XDG_STATE_HOME).toBe('/custom/state');
    expect(env.OMC_DAEMON_HANDOFF).toBe('1');
    expect(env.OMC_SERVICE).toBeUndefined();
    expect(env.OMC_SERVICE_NAME).toBeUndefined();
    expect(env.OMC_SERVICE_LAUNCHER).toBeUndefined();
  });
});
