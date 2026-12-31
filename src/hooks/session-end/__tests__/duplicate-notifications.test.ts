import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../callbacks.js', async () => {
  const actual = await vi.importActual<typeof import('../callbacks.js')>('../callbacks.js');
  return {
    ...actual,
    triggerStopCallbacks: vi.fn(async () => undefined),
  };
});

const fetchMock = vi.fn();

vi.mock('../../../features/auto-update.js', () => ({
  getOMCConfig: vi.fn(() => ({
    silentAutoUpdate: false,
    stopHookCallbacks: undefined,
    notifications: undefined,
    notificationProfiles: undefined,
  })),
}));

vi.mock('../../../notifications/config.js', async () => {
  const actual = await vi.importActual<typeof import('../../../notifications/config.js')>(
    '../../../notifications/config.js',
  );
  return {
    ...actual,
    buildConfigFromEnv: vi.fn(() => null),
    getNotificationConfig: vi.fn(() => null),
    getEnabledPlatforms: vi.fn(() => []),
  };
});

vi.mock('../../../notifications/index.js', () => ({
  notify: vi.fn(async () => undefined),
  teamWorkerQuiet: () => false,
}));

vi.mock('../../../tools/python-repl/bridge-manager.js', () => ({
  cleanupBridgeSessions: vi.fn(async () => ({
    requestedSessions: 0,
    foundSessions: 0,
    terminatedSessions: 0,
    errors: [],
  })),
}));

const workerMocks = vi.hoisted(() => ({
  processSessionEndWorker: vi.fn(),
  spawnSessionEndWorker: vi.fn(),
}));

vi.mock('../worker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../worker.js')>()),
  processSessionEndWorker: workerMocks.processSessionEndWorker,
  spawnSessionEndWorker: workerMocks.spawnSessionEndWorker,
}));
vi.mock('../../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/worktree-paths.js')>(
    '../../../lib/worktree-paths.js',
  );
  return { ...actual, resolveToWorktreeRoot: vi.fn((directory?: string) => directory ?? process.cwd()) };
});

import { processSessionEnd, runSessionEndCallbacks, runSessionEndNotifications } from '../index.js';
import { readSessionEndJob } from '../cleanup-manifest.js';
import { getOMCConfig } from '../../../features/auto-update.js';
import { buildConfigFromEnv, getEnabledPlatforms, getNotificationConfig } from '../../../notifications/config.js';
import { notify } from '../../../notifications/index.js';
import { offRecordMarkedSync, setOffRecord } from '../../../../scripts/lib/off-record-gate.mjs';

describe('processSessionEnd notification deduplication (issue #1440)', () => {
  let tmpDir: string;
  let stateRoot: string;
  let transcriptPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-session-end-dedupe-'));
    stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-session-end-state-'));
    vi.stubEnv('OMC_STATE_DIR', stateRoot);
    transcriptPath = path.join(tmpDir, 'transcript.jsonl');
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'done' }] },
      }),
      'utf-8',
    );
    vi.clearAllMocks();
    fetchMock.mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(stateRoot, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it('defers legacy callbacks without re-dispatching session-end through notify() when config only comes from stopHookCallbacks', async () => {
    vi.mocked(getOMCConfig).mockReturnValue({
      silentAutoUpdate: false,
      stopHookCallbacks: {
        discord: {
          enabled: true,
          webhookUrl: 'https://discord.com/api/webhooks/legacy',
        },
      },
      notifications: undefined,
      notificationProfiles: undefined,
    });
    vi.mocked(buildConfigFromEnv).mockReturnValue(null);
    vi.mocked(getNotificationConfig).mockReturnValue({
      enabled: true,
      events: {
        'session-end': { enabled: true },
      },
      discord: {
        enabled: true,
        webhookUrl: 'https://discord.com/api/webhooks/legacy',
      },
    });
    vi.mocked(getEnabledPlatforms).mockReturnValue(['discord']);

    await processSessionEnd({
      session_id: 'session-legacy-only',
      transcript_path: transcriptPath,
      cwd: tmpDir,
      permission_mode: 'default',
      hook_event_name: 'SessionEnd',
      reason: 'clear',
    });

    const manifest = readSessionEndJob(tmpDir, 'session-legacy-only');
    expect(manifest).toEqual(expect.objectContaining({
      producers: expect.objectContaining({ core: expect.objectContaining({ state: 'sealed' }) }),
      actions: expect.objectContaining({
        callback: expect.objectContaining({ status: 'pending', payload: expect.objectContaining({ transcriptPath, reason: 'clear' }) }),
        notification: expect.objectContaining({ status: 'pending' }),
      }),
    }));
    expect(workerMocks.spawnSessionEndWorker).toHaveBeenCalledWith({
      directory: tmpDir,
      sessionId: 'session-legacy-only',
    });
    expect(notify).not.toHaveBeenCalled();

    await runSessionEndCallbacks(tmpDir, 'session-legacy-only');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://discord.com/api/webhooks/legacy',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(notify).not.toHaveBeenCalled();
  });

  it('defers deduplicated legacy Discord callbacks and explicit notifications to the worker', async () => {
    vi.mocked(getOMCConfig).mockReturnValue({
      silentAutoUpdate: false,
      stopHookCallbacks: {
        discord: {
          enabled: true,
          webhookUrl: 'https://discord.com/api/webhooks/legacy',
        },
      },
      notifications: {
        enabled: true,
        events: {
          'session-end': { enabled: true },
        },
        discord: {
          enabled: true,
          webhookUrl: 'https://discord.com/api/webhooks/new',
        },
      },
      notificationProfiles: undefined,
    });
    vi.mocked(buildConfigFromEnv).mockReturnValue(null);
    vi.mocked(getNotificationConfig).mockReturnValue({
      enabled: true,
      events: {
        'session-end': { enabled: true },
      },
      discord: {
        enabled: true,
        webhookUrl: 'https://discord.com/api/webhooks/new',
      },
    });
    vi.mocked(getEnabledPlatforms).mockReturnValue(['discord']);

    await processSessionEnd({
      session_id: 'session-new-discord',
      transcript_path: transcriptPath,
      cwd: tmpDir,
      permission_mode: 'default',
      hook_event_name: 'SessionEnd',
      reason: 'clear',
    });

    const manifest = readSessionEndJob(tmpDir, 'session-new-discord');
    expect(manifest?.actions.callback).toEqual(expect.objectContaining({ status: 'pending' }));
    expect(manifest?.actions.notification).toEqual(expect.objectContaining({
      status: 'pending',
      payload: expect.objectContaining({ transcriptPath, reason: 'clear' }),
    }));
    expect(notify).not.toHaveBeenCalled();

    await runSessionEndCallbacks(tmpDir, 'session-new-discord');
    await runSessionEndNotifications(tmpDir, 'session-new-discord');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      'session-end',
      expect.objectContaining({
        sessionId: 'session-new-discord',
        projectPath: tmpDir,
      }),
    );
  });

  it('sends the legacy Slack callback when no explicit notification config covers Slack', async () => {
    vi.mocked(getOMCConfig).mockReturnValue({
      silentAutoUpdate: false,
      stopHookCallbacks: {
        slack: {
          enabled: true,
          webhookUrl: 'https://hooks.slack.com/services/T000/B000/LEGACY',
        },
      },
      notifications: undefined,
      notificationProfiles: undefined,
    });
    vi.mocked(buildConfigFromEnv).mockReturnValue(null);
    vi.mocked(getNotificationConfig).mockReturnValue(null);
    vi.mocked(getEnabledPlatforms).mockReturnValue([]);

    await runSessionEndCallbacks(tmpDir, 'session-legacy-slack');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://hooks.slack.com/services/T000/B000/LEGACY',
      expect.objectContaining({ method: 'POST', body: expect.stringContaining('session-legacy-slack') }),
    );
  });

  describe('off-record session end (OMC_OFF_RECORD=1 with the session marker)', () => {
    const SESSION = 'session-off-record-end';
    let offTmpDir: string;

    beforeEach(() => {
      offTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-session-end-off-record-'));
      vi.stubEnv('OMC_STATE_DIR', path.join(offTmpDir, 'state-root'));
      vi.stubEnv('OMC_JEV_LOG_DIR', path.join(offTmpDir, 'jev-logs'));
      vi.stubEnv('OMC_OFF_RECORD', '1');
      vi.clearAllMocks();
      fetchMock.mockResolvedValue({ ok: true });
      vi.stubGlobal('fetch', fetchMock);
    });

    afterEach(() => {
      fs.rmSync(offTmpDir, { recursive: true, force: true });
      vi.unstubAllEnvs();
    });

    function explicitSlackConfig() {
      vi.mocked(getOMCConfig).mockReturnValue({
        silentAutoUpdate: false,
        stopHookCallbacks: { slack: { enabled: true, webhookUrl: 'https://hooks.slack.com/services/T000/B000/OFF' } },
        notifications: { enabled: true, events: { 'session-end': { enabled: true } }, slack: { enabled: true, webhookUrl: 'https://hooks.slack.com/services/T000/B000/OFF' } },
        notificationProfiles: undefined,
      });
      vi.mocked(buildConfigFromEnv).mockReturnValue(null);
      vi.mocked(getNotificationConfig).mockReturnValue({
        enabled: true,
        events: { 'session-end': { enabled: true } },
        slack: { enabled: true, webhookUrl: 'https://hooks.slack.com/services/T000/B000/OFF' },
      });
      vi.mocked(getEnabledPlatforms).mockReturnValue(['slack']);
    }

    const LEGACY_URL = 'https://hooks.slack.com/services/T000/B000/LEGACY';
    function legacySlackConfig() {
      vi.mocked(getOMCConfig).mockReturnValue({
        silentAutoUpdate: false,
        stopHookCallbacks: { slack: { enabled: true, webhookUrl: LEGACY_URL } },
        notifications: undefined,
        notificationProfiles: undefined,
      });
      vi.mocked(buildConfigFromEnv).mockReturnValue(null);
      vi.mocked(getNotificationConfig).mockReturnValue(null);
      vi.mocked(getEnabledPlatforms).mockReturnValue([]);
    }

    it('runSessionEndCallbacks and runSessionEndNotifications send nothing for a marked session', async () => {
      explicitSlackConfig();
      setOffRecord({ sessionId: SESSION, offRecord: true });
      expect(offRecordMarkedSync(SESSION)).toBe(true);

      await runSessionEndCallbacks(offTmpDir, SESSION);
      await runSessionEndNotifications(offTmpDir, SESSION);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
    });

    it('control: the same session without the marker sends its notification', async () => {
      explicitSlackConfig();

      await runSessionEndNotifications(offTmpDir, SESSION);

      expect(notify).toHaveBeenCalledWith('session-end', expect.objectContaining({ sessionId: SESSION }));
    });

    it('a marked session sends no legacy callback; the same session without the marker sends it', async () => {
      vi.mocked(getOMCConfig).mockReturnValue({
        silentAutoUpdate: false,
        stopHookCallbacks: { slack: { enabled: true, webhookUrl: 'https://hooks.slack.com/services/T000/B000/LEGACY' } },
        notifications: undefined,
        notificationProfiles: undefined,
      });
      vi.mocked(buildConfigFromEnv).mockReturnValue(null);
      vi.mocked(getNotificationConfig).mockReturnValue(null);
      vi.mocked(getEnabledPlatforms).mockReturnValue([]);
      setOffRecord({ sessionId: SESSION, offRecord: true });

      await runSessionEndCallbacks(offTmpDir, SESSION);
      expect(fetchMock).not.toHaveBeenCalled();

      setOffRecord({ sessionId: SESSION, offRecord: false });
      await runSessionEndCallbacks(offTmpDir, SESSION);
      expect(fetchMock).toHaveBeenCalledWith(
        'https://hooks.slack.com/services/T000/B000/LEGACY',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    // The worker and the action runner start with an allowlisted environment that has neither OMC_OFF_RECORD nor
    // OMC_JEV_LOG_DIR, so the deferred actions must read the off-record state from the durable payload.
    async function endSession(sessionId: string, marked: boolean) {
      if (marked) setOffRecord({ sessionId, offRecord: true });
      await processSessionEnd({
        session_id: sessionId,
        transcript_path: transcriptPath,
        cwd: offTmpDir,
        permission_mode: 'default',
        hook_event_name: 'SessionEnd',
        reason: 'clear',
      });
      vi.stubEnv('OMC_OFF_RECORD', '');
      vi.stubEnv('OMC_JEV_LOG_DIR', '');
    }

    it('sends no legacy callback from a child that lacks the switch, for a session that was off-record when it ended', async () => {
      vi.mocked(getOMCConfig).mockReturnValue({
        silentAutoUpdate: false,
        stopHookCallbacks: { slack: { enabled: true, webhookUrl: 'https://hooks.slack.com/services/T000/B000/LEGACY' } },
        notifications: undefined,
        notificationProfiles: undefined,
      });
      vi.mocked(buildConfigFromEnv).mockReturnValue(null);
      vi.mocked(getNotificationConfig).mockReturnValue(null);
      vi.mocked(getEnabledPlatforms).mockReturnValue([]);

      await endSession(SESSION, true);
      await runSessionEndCallbacks(offTmpDir, SESSION);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(readSessionEndJob(offTmpDir, SESSION)?.actions.callback.payload?.offRecord).toBe(true);
    });

    it('sends no notification from a child that lacks the switch, for a session that was off-record when it ended', async () => {
      explicitSlackConfig();

      await endSession(SESSION, true);
      await runSessionEndNotifications(offTmpDir, SESSION);

      expect(notify).not.toHaveBeenCalled();
    });

    it('control: a session that was on record when it ended still sends its notification from a child that lacks the switch', async () => {
      explicitSlackConfig();

      await endSession(SESSION, false);
      await runSessionEndNotifications(offTmpDir, SESSION);

      expect(notify).toHaveBeenCalledWith('session-end', expect.objectContaining({ sessionId: SESSION }));
    });

    it('control: a session that was on record when it ended still sends the legacy callback from a child that lacks the switch', async () => {
      legacySlackConfig();

      await endSession(SESSION, false);
      await runSessionEndCallbacks(offTmpDir, SESSION);

      expect(fetchMock).toHaveBeenCalledWith(LEGACY_URL, expect.objectContaining({ method: 'POST' }));
    });

    it('a repeated end of a session switched off after its first end sends no legacy callback', async () => {
      legacySlackConfig();

      await endSession(SESSION, false);
      // The second end runs with the switch on and the session marked; the job of the first end must take that state.
      vi.stubEnv('OMC_OFF_RECORD', '1');
      await endSession(SESSION, true);
      await runSessionEndCallbacks(offTmpDir, SESSION);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(readSessionEndJob(offTmpDir, SESSION)?.actions.callback.payload?.offRecord).toBe(true);
    });

    it('a repeated end of a session switched back on after its first end sends the legacy callback', async () => {
      legacySlackConfig();

      await endSession(SESSION, true);
      setOffRecord({ sessionId: SESSION, offRecord: false });
      vi.stubEnv('OMC_OFF_RECORD', '1');
      await endSession(SESSION, false);
      await runSessionEndCallbacks(offTmpDir, SESSION);

      expect(fetchMock).toHaveBeenCalledWith(LEGACY_URL, expect.objectContaining({ method: 'POST' }));
    });
  });

  it('skips the legacy Slack callback when explicit notifications already send to Slack', async () => {
    vi.mocked(getOMCConfig).mockReturnValue({
      silentAutoUpdate: false,
      stopHookCallbacks: {
        slack: {
          enabled: true,
          webhookUrl: 'https://hooks.slack.com/services/T000/B000/LEGACY',
        },
      },
      notifications: {
        enabled: true,
        events: {
          'session-end': { enabled: true },
        },
        slack: {
          enabled: true,
          webhookUrl: 'https://hooks.slack.com/services/T000/B000/NEW',
        },
      },
      notificationProfiles: undefined,
    });
    vi.mocked(buildConfigFromEnv).mockReturnValue(null);
    vi.mocked(getNotificationConfig).mockReturnValue({
      enabled: true,
      events: {
        'session-end': { enabled: true },
      },
      slack: {
        enabled: true,
        webhookUrl: 'https://hooks.slack.com/services/T000/B000/NEW',
      },
    });
    vi.mocked(getEnabledPlatforms).mockReturnValue(['slack']);

    await runSessionEndCallbacks(tmpDir, 'session-new-slack');

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
