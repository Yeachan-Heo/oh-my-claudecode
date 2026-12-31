import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const fetchMock = vi.fn();
const LEGACY_URL = 'https://hooks.slack.com/services/T000/B000/LEGACY';

const workerMocks = vi.hoisted(() => ({
  processSessionEndWorker: vi.fn(),
  spawnSessionEndWorker: vi.fn(() => true),
}));

vi.mock('../worker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../worker.js')>()),
  processSessionEndWorker: workerMocks.processSessionEndWorker,
  spawnSessionEndWorker: workerMocks.spawnSessionEndWorker,
}));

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
  notify: vi.fn(async () => ({ anySuccess: true })),
  teamWorkerQuiet: () => false,
}));

vi.mock('../../../openclaw/index.js', () => ({
  wakeOpenClaw: vi.fn(async () => ({ gateway: 'test', success: true })),
}));

vi.mock('../../../tools/python-repl/bridge-manager.js', () => ({
  cleanupBridgeSessions: vi.fn(async () => ({
    requestedSessions: 0,
    foundSessions: 0,
    terminatedSessions: 0,
    errors: [],
  })),
}));

vi.mock('../../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/worktree-paths.js')>(
    '../../../lib/worktree-paths.js',
  );
  return { ...actual, resolveToWorktreeRoot: vi.fn((directory?: string) => directory ?? process.cwd()) };
});

import { publishSessionEndBootstrap, type SessionEndBootstrapInput } from '../foreground-bootstrap.js';
import { runSessionEndCallbacks, runSessionEndNotifications, runSessionEndOpenClaw } from '../index.js';
import { readSessionEndJob, sealWikiManifest } from '../cleanup-manifest.js';
import { getOMCConfig } from '../../../features/auto-update.js';
import { buildConfigFromEnv, getEnabledPlatforms, getNotificationConfig } from '../../../notifications/config.js';
import { notify } from '../../../notifications/index.js';
import { wakeOpenClaw } from '../../../openclaw/index.js';
import { setOffRecord } from '../../../../scripts/lib/off-record-gate.mjs';

// The plugin path: scripts/session-end.mjs seals the wiki producer with no work, then publishSessionEndBootstrap prepares the job the deferred actions read.
describe('plugin SessionEnd path and the off-record switch', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-plugin-session-end-off-record-'));
    vi.stubEnv('OMC_STATE_DIR', path.join(tmpDir, 'state-root'));
    vi.stubEnv('OMC_JEV_LOG_DIR', path.join(tmpDir, 'jev-logs'));
    vi.stubEnv('OMC_OFF_RECORD', '1');
    vi.stubEnv('OMC_OPENCLAW', '1');
    vi.clearAllMocks();
    fetchMock.mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    notificationAndLegacyConfig();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  // Explicit notification config and legacy Slack, so that the session-end notification and the legacy callback both have something to send.
  function notificationAndLegacyConfig() {
    vi.mocked(getOMCConfig).mockReturnValue({
      silentAutoUpdate: false,
      stopHookCallbacks: { slack: { enabled: true, webhookUrl: LEGACY_URL } },
      notifications: { enabled: true },
      notificationProfiles: undefined,
    });
    vi.mocked(buildConfigFromEnv).mockReturnValue(null);
    vi.mocked(getNotificationConfig).mockReturnValue({ enabled: true });
    vi.mocked(getEnabledPlatforms).mockReturnValue([]);
  }

  function sessionEnd(sessionId: string): SessionEndBootstrapInput {
    return {
      session_id: sessionId,
      transcript_path: path.join(tmpDir, 'transcript.jsonl'),
      cwd: tmpDir,
      permission_mode: 'default',
      hook_event_name: 'SessionEnd',
      reason: 'other',
    };
  }

  // The SessionEnd hook seals the wiki producer with no work before the core bootstrap, in this order.
  async function publishSessionEnd(sessionId: string) {
    sealWikiManifest(tmpDir, sessionId);
    await publishSessionEndBootstrap(sessionEnd(sessionId));
  }

  // The worker and the action runner start with an allowlisted environment: no OMC_OFF_RECORD, no OMC_JEV_LOG_DIR.
  function workerEnvironment() {
    vi.stubEnv('OMC_OFF_RECORD', '');
    vi.stubEnv('OMC_JEV_LOG_DIR', '');
  }

  async function runDeferredEgress(sessionId: string) {
    await runSessionEndCallbacks(tmpDir, sessionId);
    await runSessionEndNotifications(tmpDir, sessionId);
    await runSessionEndOpenClaw(tmpDir, sessionId);
  }

  it('sends no callback, no notification and no OpenClaw wake for a session that is off-record when it ends', async () => {
    const SESSION = 'session-plugin-off';
    setOffRecord({ sessionId: SESSION, offRecord: true });

    await publishSessionEnd(SESSION);
    expect(readSessionEndJob(tmpDir, SESSION)?.actions.callback.payload?.offRecord).toBe(true);

    workerEnvironment();
    await runDeferredEgress(SESSION);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(wakeOpenClaw).not.toHaveBeenCalled();
  });

  it('sends the legacy callback, the session-end notification and the OpenClaw wake for a session that is on record when it ends', async () => {
    const SESSION = 'session-plugin-on';

    await publishSessionEnd(SESSION);
    expect(readSessionEndJob(tmpDir, SESSION)?.actions.callback.payload?.offRecord).toBeUndefined();

    workerEnvironment();
    await runDeferredEgress(SESSION);

    expect(fetchMock).toHaveBeenCalledWith(LEGACY_URL, expect.objectContaining({ method: 'POST' }));
    expect(notify).toHaveBeenCalledWith('session-end', expect.objectContaining({ sessionId: SESSION }));
    expect(wakeOpenClaw).toHaveBeenCalledWith('session-end', expect.objectContaining({ sessionId: SESSION }));
  });

  it('a repeated end of a session switched off after its first end sends nothing from the first job', async () => {
    const SESSION = 'session-plugin-repeat';

    await publishSessionEnd(SESSION);
    setOffRecord({ sessionId: SESSION, offRecord: true });
    await publishSessionEnd(SESSION);
    expect(readSessionEndJob(tmpDir, SESSION)?.actions.callback.payload?.offRecord).toBe(true);

    workerEnvironment();
    await runDeferredEgress(SESSION);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(wakeOpenClaw).not.toHaveBeenCalled();
  });
});
