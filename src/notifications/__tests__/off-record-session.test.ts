import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { NotificationConfig } from '../types.js';
import { notify } from '../index.js';
import { setOffRecord } from '../../../scripts/lib/off-record-gate.mjs';

// The real activation, verbosity and off-record rules run; only the config source, tmux and the network are replaced.
let mockConfig: NotificationConfig | null = null;
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  getNotificationConfig: () => mockConfig,
}));

vi.mock('../tmux.js', () => ({
  getCurrentTmuxSession: () => null,
  getCurrentTmuxPaneId: () => null,
  getTeamTmuxSessions: () => [],
  formatTmuxInfo: () => null,
}));

vi.mock('../hook-config.js', () => ({
  getHookConfig: () => null,
  resolveEventTemplate: () => undefined,
  resetHookConfigCache: vi.fn(),
  mergeHookConfigIntoNotificationConfig: (_hook: unknown, config: unknown) => config,
}));

const WEBHOOK_URL = 'https://hooks.example.com/omc';

describe('notify in an off-record Claude Code session', () => {
  let dir: string;
  let fetchMock: ReturnType<typeof vi.fn>;
  const SESSION = 'session-graph-off';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-notify-off-record-'));
    fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('OMC_JEV_LOG_DIR', path.join(dir, 'jev-logs'));
    vi.stubEnv('OMC_OFF_RECORD', '1');
    vi.stubEnv('OMC_WEBHOOK', '1');
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', SESSION);
    mockConfig = { enabled: true, verbosity: 'verbose', webhook: { enabled: true, url: WEBHOOK_URL } };
    setOffRecord({ sessionId: SESSION, offRecord: true });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    mockConfig = null;
  });

  it('sends nothing for an event that names another id, such as a graph run', async () => {
    await expect(notify('approval-request', { sessionId: 'run-graph-1', message: 'approve?' })).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends the same event when the Claude Code session is on record', async () => {
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'session-graph-on');

    const result = await notify('approval-request', { sessionId: 'run-graph-2', message: 'approve?' });

    expect(result?.anySuccess).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(WEBHOOK_URL, expect.objectContaining({ method: 'POST' }));
  });
});
