import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setOffRecord } from '../../../scripts/lib/off-record-gate.mjs';

const mocks = vi.hoisted(() => ({
  initSilentAutoUpdate: vi.fn(),
  startReplyListener: vi.fn(),
  dispatchNotificationInBackground: vi.fn(),
}));

vi.mock('../../features/auto-update.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  initSilentAutoUpdate: mocks.initSilentAutoUpdate,
}));

vi.mock('../../notifications/reply-listener.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  startReplyListener: mocks.startReplyListener,
}));

vi.mock('../../notifications/config.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getReplyConfig: () => ({ enabled: true }),
  getReplyListenerConfig: () => ({ enabled: true }),
  getNotificationConfig: () => ({}),
  getReplyListenerPlatformConfig: () => ({}),
}));

vi.mock('../background-notifications.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  dispatchNotificationInBackground: mocks.dispatchNotificationInBackground,
}));

import { _openclaw, processHook } from '../bridge.js';

const SESSION = 'bridge-off-record-start';

describe('bridge session-start off-record gate', () => {
  let root: string;
  let directory: string;
  let jevLogDir: string;
  let wakeSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-bridge-off-record-'));
    directory = join(root, 'project');
    mkdirSync(join(directory, '.omc', 'state'), { recursive: true });
    jevLogDir = join(root, 'jev-logs');
    vi.stubEnv('OMC_OFF_RECORD', '1');
    vi.stubEnv('OMC_JEV_LOG_DIR', jevLogDir);
    mocks.initSilentAutoUpdate.mockClear();
    mocks.startReplyListener.mockClear();
    mocks.dispatchNotificationInBackground.mockClear();
    wakeSpy = vi.spyOn(_openclaw, 'wake');
  });

  afterEach(() => {
    wakeSpy.mockRestore();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('an off-record session sends no session-start notification and no OpenClaw wake, and starts neither the auto-update check nor the reply listener', async () => {
    setOffRecord({ sessionId: SESSION, offRecord: true }, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: jevLogDir });

    const result = await processHook('session-start', { sessionId: SESSION, directory });
    expect(result.continue).toBe(true);

    expect(mocks.dispatchNotificationInBackground).not.toHaveBeenCalledWith('session-start', expect.anything());
    expect(wakeSpy).not.toHaveBeenCalledWith('session-start', expect.anything());
    expect(mocks.initSilentAutoUpdate).not.toHaveBeenCalled();
    // The reply listener is imported only when the session is on record, so no import chain can start it later either.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(mocks.startReplyListener).not.toHaveBeenCalled();
  });

  it('a marker that cannot be read counts as off-record', async () => {
    mkdirSync(join(jevLogDir, 'off-record'), { recursive: true });
    symlinkSync(join(root, 'no-such-target'), join(jevLogDir, 'off-record', SESSION));

    const result = await processHook('session-start', { sessionId: SESSION, directory });
    expect(result.continue).toBe(true);

    expect(mocks.dispatchNotificationInBackground).not.toHaveBeenCalledWith('session-start', expect.anything());
    expect(wakeSpy).not.toHaveBeenCalledWith('session-start', expect.anything());
    expect(mocks.initSilentAutoUpdate).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(mocks.startReplyListener).not.toHaveBeenCalled();
  });

  it('control: an on-record session sends the session-start notification, wakes OpenClaw, starts the silent auto-update check and the reply listener', async () => {
    const result = await processHook('session-start', { sessionId: SESSION, directory });
    expect(result.continue).toBe(true);

    expect(mocks.dispatchNotificationInBackground).toHaveBeenCalledWith(
      'session-start',
      expect.objectContaining({ sessionId: SESSION }),
    );
    expect(wakeSpy).toHaveBeenCalledWith('session-start', expect.objectContaining({ sessionId: SESSION }));
    expect(mocks.initSilentAutoUpdate).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(mocks.startReplyListener).toHaveBeenCalledTimes(1));
  });
});
