/**
 * Handoff of the background poll loop to newer installed code (OMC_DAEMON_HANDOFF=1).
 *
 * The successor is a mocked child process. The announced code is a fake package root whose daemon.js loads in a real
 * node process. Only setTimeout is faked, so the poll loop sleeps on a fake timer after its exit path: a test that
 * leaves the loop running keeps it asleep, and the fake timers are dropped with it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { EventEmitter } from 'events';
import { pathToFileURL } from 'url';
import type { BlockedPane, DaemonConfig, DaemonState } from '../../features/rate-limit-wait/types.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';

const { mockSpawn, mockCheckRateLimitStatus } = vi.hoisted(() => ({
  mockSpawn: vi.fn(),
  mockCheckRateLimitStatus: vi.fn(),
}));

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return { ...actual, spawn: mockSpawn };
});

vi.mock('../../features/rate-limit-wait/rate-limit-monitor.js', async () => {
  const actual = await vi.importActual<typeof import('../../features/rate-limit-wait/rate-limit-monitor.js')>(
    '../../features/rate-limit-wait/rate-limit-monitor.js',
  );
  return { ...actual, checkRateLimitStatus: mockCheckRateLimitStatus };
});

const NEW_VERSION = '999.0.0';
// Real-time bound for vi.waitFor: a node child that loads a module takes a moment to start.
const WAIT_MS = 15_000;
const TEST_MS = 30_000;

describe('daemon handoff to newer installed code', () => {
  const originalEnv = { ...process.env };
  // realpath: the daemon compares paths it reads back, and a symlinked tmp root (macOS) would differ from them.
  const testDir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-daemon-handoff-test-')));
  const stateFile = join(testDir, 'state.json');
  const pidFile = join(testDir, 'daemon.pid');
  const logFile = join(testDir, 'daemon.log');
  const config: Required<DaemonConfig> = {
    stateFilePath: stateFile,
    pidFilePath: pidFile,
    logFilePath: logFile,
    pollIntervalMs: 1234,
    paneLinesToCapture: 15,
    verbose: false,
  };
  const newRoot = join(testDir, 'new-root');
  const newDaemon = join(newRoot, 'dist', 'features', 'rate-limit-wait', 'daemon.js');

  let daemon: typeof import('../../features/rate-limit-wait/daemon.js');
  let code: typeof import('../../lib/daemon-code.js');
  let running: string;

  function writeNewerRoot(): void {
    mkdirSync(join(newRoot, 'dist', 'features', 'rate-limit-wait'), { recursive: true });
    writeFileSync(
      join(newRoot, 'package.json'),
      JSON.stringify({ name: 'oh-my-claudecode', version: NEW_VERSION, type: 'module' }),
    );
    writeFileSync(newDaemon, 'export {};\n');
  }

  // One blocked pane: the handoff must carry it to the successor and keep it if the successor fails.
  function writeBlockedState(): void {
    const pane: BlockedPane = {
      id: '%7',
      session: 'work',
      windowIndex: 0,
      windowName: 'agent',
      paneIndex: 0,
      isActive: false,
      analysis: { hasClaudeCode: true, hasRateLimitMessage: true, isBlocked: true, confidence: 1 },
      firstDetectedAt: new Date('2026-12-31T08:00:00Z'),
      resumeAttempted: false,
    };
    const state: DaemonState = {
      isRunning: true,
      pid: 1111,
      startedAt: new Date('2026-12-31T08:00:00Z'),
      lastPollAt: null,
      rateLimitStatus: null,
      blockedPanes: [pane],
      resumedPaneIds: [],
      totalResumeAttempts: 0,
      successfulResumes: 0,
      errorCount: 0,
    };
    writeFileSync(stateFile, JSON.stringify(state));
  }

  // The successor reports 'exitCode' and 'signalCode' as null, as a running child does; watchSuccessor reads both.
  function fakeSuccessor(pid: number) {
    return Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null, unref: vi.fn() });
  }

  function announceNewer(): void {
    expect(code.announceDaemonCode(newRoot, { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
  }

  // The env block of the user's settings.json, which the service reads at every start of the daemon.
  function writeSettingsEnv(env: Record<string, string>): void {
    mkdirSync(join(testDir, '.claude'), { recursive: true });
    writeFileSync(join(testDir, '.claude', 'settings.json'), JSON.stringify({ env }));
  }

  // The service flag is read when the modules load, so the daemon is loaded again under the service.
  async function loadUnderService(): Promise<void> {
    process.env.OMC_SERVICE = '1';
    vi.resetModules();
    daemon = await import('../../features/rate-limit-wait/daemon.js');
  }

  function readJson(file: string): Record<string, unknown> {
    return JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
  }

  beforeEach(async () => {
    vi.resetModules();
    mkdirSync(testDir, { recursive: true });
    process.env = {
      ...originalEnv,
      HOME: testDir,
      USERPROFILE: testDir,
      OMC_HOME: join(testDir, '.omc'),
      CLAUDE_CONFIG_DIR: join(testDir, '.claude'),
      OMC_DAEMON_HANDOFF: '1',
    };
    delete process.env.OMC_SERVICE;
    delete process.env.OMC_SERVICE_NAME;
    delete process.env.OMC_SERVICE_LAUNCHER;
    // Credentials from the host would change the usage profile the daemon scopes its state to.
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.MINIMAX_API_KEY;
    delete process.env.KIMI_API_KEY;
    mockSpawn.mockReset();
    mockCheckRateLimitStatus.mockReset();
    mockCheckRateLimitStatus.mockResolvedValue(null);

    daemon = await import('../../features/rate-limit-wait/daemon.js');
    code = await import('../../lib/daemon-code.js');
    running = code.RUNNING_VERSION;
    writeNewerRoot();
    writeBlockedState();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    rmSync(testDir, { recursive: true, force: true });
  });

  it('keeps the PID, state and blocked pane of this process when the successor fails', async () => {
    announceNewer();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const successor = fakeSuccessor(5555);
    mockSpawn.mockReturnValue(successor);

    void daemon.pollLoop(config, true);
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledOnce(), { timeout: WAIT_MS });
    const [, args, spawnOptions] = mockSpawn.mock.calls[0]!;
    expect(args[1]).toContain(pathToFileURL(newDaemon).href);
    expect(readJson(spawnOptions.env.OMC_DAEMON_CONFIG_FILE).pollIntervalMs).toBe(1234);
    await vi.waitFor(() => expect(readFileSync(pidFile, 'utf-8')).toMatch(/^5555/), { timeout: WAIT_MS });

    successor.emit('exit', 1, null);
    await vi.waitFor(() => expect(readFileSync(logFile, 'utf-8')).toContain(
      `OMC ${NEW_VERSION} did not start; staying on ${running}`,
    ), { timeout: WAIT_MS });

    expect(readFileSync(pidFile, 'utf-8').split('\n')[0]).toBe(String(process.pid));
    expect(daemon.readDaemonState(config)?.blockedPanes.map((pane) => pane.id)).toEqual(['%7']);
    expect(exit).not.toHaveBeenCalled();
  }, TEST_MS);

  it('ends with the successor when it is stopped on purpose, and leaves its PID file alone', async () => {
    announceNewer();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const successor = fakeSuccessor(5555);
    mockSpawn.mockReturnValue(successor);

    const run = daemon.pollLoop(config, true);
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledOnce(), { timeout: WAIT_MS });
    await vi.waitFor(() => expect(readFileSync(pidFile, 'utf-8')).toMatch(/^5555/), { timeout: WAIT_MS });

    successor.emit('exit', 0, null);
    await run;

    expect(exit).toHaveBeenCalledWith(0);
    expect(readFileSync(pidFile, 'utf-8')).toMatch(/^5555/);
    // No panel work happens in the process that handed off.
    expect(mockCheckRateLimitStatus).not.toHaveBeenCalled();
  }, TEST_MS);

  it('moves to the successor when it is still up after the wait', async () => {
    announceNewer();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    mockSpawn.mockReturnValue(fakeSuccessor(5555));

    const run = daemon.pollLoop(config, true);
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledOnce(), { timeout: WAIT_MS });
    await vi.advanceTimersByTimeAsync(5000);
    await run;

    expect(exit).toHaveBeenCalledWith(0);
    expect(readFileSync(logFile, 'utf-8')).toContain(
      `Moved from OMC ${running} to ${NEW_VERSION} (PID ${process.pid} -> 5555)`,
    );
    expect(readFileSync(pidFile, 'utf-8')).toMatch(/^5555/);
  }, TEST_MS);

  it('ends without restoring its PID when a stop was requested for the successor that then fails', async () => {
    announceNewer();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const successor = fakeSuccessor(5555);
    mockSpawn.mockReturnValue(successor);

    const run = daemon.pollLoop(config, true);
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledOnce(), { timeout: WAIT_MS });
    await vi.waitFor(() => expect(readFileSync(pidFile, 'utf-8')).toMatch(/^5555/), { timeout: WAIT_MS });

    // stopDaemon writes this request before it signals the PID the file names.
    writeFileSync(`${pidFile}.stop`, '5555');
    successor.emit('exit', 1, null);
    await run;

    expect(exit).toHaveBeenCalledWith(0);
    expect(readFileSync(pidFile, 'utf-8')).toMatch(/^5555/);
    expect(existsSync(`${pidFile}.stop`)).toBe(false);
    expect(readFileSync(logFile, 'utf-8')).not.toContain(`OMC ${NEW_VERSION} did not start`);
  }, TEST_MS);

  it('stays on the running code when the newer code does not load', async () => {
    announceNewer();
    writeFileSync(newDaemon, "throw new Error('broken');\n");

    void daemon.pollLoop(config, true);
    await vi.waitFor(() => expect(readFileSync(logFile, 'utf-8')).toContain(
      `OMC ${NEW_VERSION} does not load; staying on ${running}`,
    ), { timeout: WAIT_MS });

    expect(mockSpawn).not.toHaveBeenCalled();
    expect(code.nextDaemonCode()).toBeNull();
  }, TEST_MS);

  it('exits with code 75 when the service would start newer code that loads', async () => {
    const launcher = join(testDir, 'launcher.cjs');
    writeFileSync(launcher, `console.log(${JSON.stringify(JSON.stringify({ version: NEW_VERSION, root: newRoot }))});\n`);
    process.env.OMC_SERVICE = '1';
    process.env.OMC_SERVICE_NAME = 'omc';
    process.env.OMC_SERVICE_LAUNCHER = launcher;
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    await daemon.pollLoop(config);

    expect(exit).toHaveBeenCalledWith(75);
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(readFileSync(logFile, 'utf-8')).toContain(
      `OMC ${NEW_VERSION} is installed; exiting with code 75 so the service starts it`,
    );
  }, TEST_MS);

  it('exits with code 75 under the service without OMC_DAEMON_HANDOFF=1 when the settings change', async () => {
    delete process.env.OMC_DAEMON_HANDOFF;
    writeSettingsEnv({ OMC_RELAY: '1' });
    await loadUnderService();
    writeSettingsEnv({ OMC_RELAY: '0' });
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    const run = daemon.pollLoop(config);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(75), { timeout: WAIT_MS });
    await run;

    expect(mockSpawn).not.toHaveBeenCalled();
    expect(readFileSync(logFile, 'utf-8')).toContain(
      'the OMC_* settings in settings.json changed; exiting with code 75 so the service starts it',
    );
  }, TEST_MS);

  it('keeps polling under the service without OMC_DAEMON_HANDOFF=1 while the settings stay the same', async () => {
    delete process.env.OMC_DAEMON_HANDOFF;
    writeSettingsEnv({ OMC_RELAY: '1' });
    await loadUnderService();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    void daemon.pollLoop(config);
    await vi.waitFor(() => expect(readJson(stateFile).lastPollAt).not.toBeNull(), { timeout: WAIT_MS });

    expect(exit).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
  }, TEST_MS);

  it('without OMC_DAEMON_HANDOFF=1 starts no successor and drops a version an earlier run recorded', async () => {
    delete process.env.OMC_DAEMON_HANDOFF;
    announceNewer();
    writeFileSync(stateFile, JSON.stringify({ ...readJson(stateFile), version: '0.0.0-old' }));

    void daemon.pollLoop(config, true);
    await vi.waitFor(() => expect(readJson(stateFile).lastPollAt).not.toBeNull(), { timeout: WAIT_MS });

    expect(mockSpawn).not.toHaveBeenCalled();
    expect(readJson(stateFile)).not.toHaveProperty('version');
  }, TEST_MS);

  it('records the running version in the state while OMC_DAEMON_HANDOFF=1', async () => {
    void daemon.pollLoop(config, true);
    await vi.waitFor(() => expect(readJson(stateFile).lastPollAt).not.toBeNull(), { timeout: WAIT_MS });

    expect(readJson(stateFile).version).toBe(running);
    expect(mockSpawn).not.toHaveBeenCalled();
  }, TEST_MS);

  it('keeps the panels the successor saved while this process waited: a resumed pane stays resumed, a new one stays blocked', async () => {
    announceNewer();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const successor = fakeSuccessor(5555);
    mockSpawn.mockReturnValue(successor);

    void daemon.pollLoop(config, true);
    await vi.waitFor(() => expect(readJson(stateFile).pid).toBe(5555), { timeout: WAIT_MS });

    // The successor resumed %7 and found %8 blocked while this process waited.
    const saved = daemon.readDaemonState(config)!;
    saved.resumedPaneIds = ['%7'];
    saved.blockedPanes.push({ ...saved.blockedPanes[0]!, id: '%8' });
    writeFileSync(stateFile, JSON.stringify(saved));

    successor.emit('exit', 1, null);
    await vi.waitFor(() => expect(readFileSync(logFile, 'utf-8')).toContain(
      `OMC ${NEW_VERSION} did not start; staying on ${running}`,
    ), { timeout: WAIT_MS });

    const after = daemon.readDaemonState(config);
    expect(after?.resumedPaneIds).toEqual(['%7']);
    expect(after?.blockedPanes.map((pane) => pane.id)).toEqual(['%7', '%8']);
    expect(exit).not.toHaveBeenCalled();
  }, TEST_MS);

  it('has a restart notice that is due from the stored time and the clock it is given', () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const now = Date.parse('2027-01-03T12:00:00Z');
    expect(daemon.restartNoticeDue(undefined, now)).toBe(true);
    expect(daemon.restartNoticeDue(new Date(now - DAY_MS + 1).toISOString(), now)).toBe(false);
    expect(daemon.restartNoticeDue(new Date(now - DAY_MS).toISOString(), now)).toBe(true);
    expect(daemon.restartNoticeDue(new Date(now + 60_000).toISOString(), now)).toBe(true);
    expect(daemon.restartNoticeDue('not a time', now)).toBe(true);
  });

  it('writes the restart notice for newer installed code in the foreground and records when', async () => {
    announceNewer();
    void daemon.pollLoop(config);
    await vi.waitFor(() => expect(readJson(stateFile).lastPollAt).not.toBeNull(), { timeout: WAIT_MS });

    expect(readFileSync(logFile, 'utf-8')).toContain(`OMC ${NEW_VERSION} is installed. Restart this process to use it.`);
    expect(Date.parse(readJson(stateFile).restartNoticeAt as string)).toBeLessThanOrEqual(Date.now());
  }, TEST_MS);

  it('does not repeat the restart notice within 24 hours of the last one', async () => {
    announceNewer();
    const lastNotice = new Date(Date.now() - 23 * 60 * 60 * 1000).toISOString();
    writeFileSync(stateFile, JSON.stringify({ ...readJson(stateFile), restartNoticeAt: lastNotice }));

    void daemon.pollLoop(config);
    await vi.waitFor(() => expect(readJson(stateFile).lastPollAt).not.toBeNull(), { timeout: WAIT_MS });

    expect(readFileSync(logFile, 'utf-8')).not.toContain('is installed. Restart this process');
    expect(readJson(stateFile).restartNoticeAt).toBe(lastNotice);
  }, TEST_MS);

  it('writes the restart notice again once 24 hours have passed since the last one', async () => {
    announceNewer();
    const lastNotice = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    writeFileSync(stateFile, JSON.stringify({ ...readJson(stateFile), restartNoticeAt: lastNotice }));

    void daemon.pollLoop(config);
    await vi.waitFor(() => expect(readJson(stateFile).lastPollAt).not.toBeNull(), { timeout: WAIT_MS });

    expect(readFileSync(logFile, 'utf-8')).toContain(`OMC ${NEW_VERSION} is installed. Restart this process to use it.`);
    expect(readJson(stateFile).restartNoticeAt).not.toBe(lastNotice);
  }, TEST_MS);

  describe('omc wait status Version line', () => {
    async function statusOutput(): Promise<string> {
      const { waitStatusCommand } = await import('../../cli/commands/wait.js');
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      });
      await waitStatusCommand({});
      return lines.join('\n');
    }

    // The status reads the default daemon files under OMC_HOME, not the config the tests above pass in.
    function runningDefaultDaemon(extra: Partial<DaemonState> = {}): void {
      mkdirSync(getGlobalOmcStatePath(), { recursive: true });
      writeFileSync(getGlobalOmcStatePath('rate-limit-daemon.pid'), String(process.pid));
      const state: DaemonState = {
        isRunning: true,
        pid: process.pid,
        startedAt: new Date('2027-01-02T08:00:00Z'),
        lastPollAt: null,
        rateLimitStatus: null,
        blockedPanes: [],
        resumedPaneIds: [],
        totalResumeAttempts: 0,
        successfulResumes: 0,
        errorCount: 0,
        ...extra,
      };
      writeFileSync(getGlobalOmcStatePath('rate-limit-daemon.json'), JSON.stringify(state));
    }

    it('prints the version the running daemon records while OMC_DAEMON_HANDOFF=1', async () => {
      runningDefaultDaemon({ version: NEW_VERSION });
      expect(await statusOutput()).toContain(`Version: ${NEW_VERSION}`);
    });

    it('says a daemon with no recorded version predates version tracking', async () => {
      runningDefaultDaemon();
      expect(await statusOutput()).toContain('Version: from before version tracking');
    });

    it('prints no Version line while OMC_DAEMON_HANDOFF is off', async () => {
      delete process.env.OMC_DAEMON_HANDOFF;
      runningDefaultDaemon({ version: NEW_VERSION });
      expect(await statusOutput()).not.toContain('Version:');
    });

    it('prints the monthly reset time while the monthly window is the limit', async () => {
      const monthlyReset = new Date('2027-02-01T00:00:00Z');
      mockCheckRateLimitStatus.mockResolvedValue({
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
        lastCheckedAt: new Date('2027-01-02T08:00:00Z'),
      });

      const output = await statusOutput();

      expect(output).toContain(`Monthly resets: ${monthlyReset.toLocaleString()}`);
      expect(output).not.toContain('Weekly resets:');
    });
  });
});
