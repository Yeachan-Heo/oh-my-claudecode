/**
 * report_stuck notifies the owner only when the agent-stuck event is switched on in the notification config: a config with an
 * enabled Discord platform and no agent-stuck entry sends nothing; an explicit agent-stuck entry sends one message that names the
 * category, also at the default verbosity.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const mockGetNotificationConfig = vi.fn();
const mockDispatch = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ event: 'agent-stuck', results: [], anySuccess: true }));

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  getNotificationConfig: () => mockGetNotificationConfig(),
}));
vi.mock('../dispatcher.js', () => ({
  dispatchNotifications: (...args: unknown[]) => mockDispatch(...args),
}));

const SAVED = { OMC_STATE_DIR: process.env.OMC_STATE_DIR, OMC_SESSION_ID: process.env.OMC_SESSION_ID, OMC_DISCORD: process.env.OMC_DISCORD, OMC_NOTIFY_VERBOSITY: process.env.OMC_NOTIFY_VERBOSITY };
let stateDir: string;

const discordOn = { enabled: true, discord: { enabled: true, webhookUrl: 'https://example.invalid/hook' } };

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'agent-stuck-'));
  process.env.OMC_STATE_DIR = stateDir;
  process.env.OMC_SESSION_ID = 's1';
  process.env.OMC_DISCORD = '1';
  delete process.env.OMC_NOTIFY_VERBOSITY;
  mockGetNotificationConfig.mockReset();
  mockDispatch.mockClear();
});

afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
  for (const [name, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  vi.resetModules();
});

async function report() {
  const { stuckReportTool } = await import('../../tools/stuck-tools.js');
  return stuckReportTool.handler({ category: 'looping', detail: 'same call again' });
}

describe('report_stuck notification gate', () => {
  it('sends nothing when only a platform is enabled and the agent-stuck entry is absent', async () => {
    mockGetNotificationConfig.mockReturnValue(discordOn);
    await report();
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it('sends one message naming the category when agent-stuck is enabled', async () => {
    mockGetNotificationConfig.mockReturnValue({ ...discordOn, events: { 'agent-stuck': { enabled: true } } });
    await report();
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockDispatch.mock.calls[0])).toContain('looping');
  });

  it('still sends at minimal verbosity, because the event is explicitly enabled', async () => {
    process.env.OMC_NOTIFY_VERBOSITY = 'minimal';
    mockGetNotificationConfig.mockReturnValue({ ...discordOn, verbosity: 'minimal', events: { 'agent-stuck': { enabled: true } } });
    await report();
    expect(mockDispatch).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when the agent-stuck entry is disabled', async () => {
    mockGetNotificationConfig.mockReturnValue({ ...discordOn, events: { 'agent-stuck': { enabled: false } } });
    await report();
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it('still sends one message without OMC_SESSION_ID, naming the session unknown', async () => {
    delete process.env.OMC_SESSION_ID;
    mockGetNotificationConfig.mockReturnValue({ ...discordOn, events: { 'agent-stuck': { enabled: true } } });
    await report();
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockDispatch.mock.calls[0])).toContain('unknown');
    expect(JSON.stringify(mockDispatch.mock.calls[0])).toContain('looping');
  });

  it('sends at most one message per session and category, and a new category is sent', async () => {
    mockGetNotificationConfig.mockReturnValue({ ...discordOn, events: { 'agent-stuck': { enabled: true } } });
    const { stuckReportTool } = await import('../../tools/stuck-tools.js');
    await stuckReportTool.handler({ category: 'looping', detail: 'first' });
    await stuckReportTool.handler({ category: 'looping', detail: 'second' });
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    await stuckReportTool.handler({ category: 'task_failure', detail: 'third' });
    expect(mockDispatch).toHaveBeenCalledTimes(2);
  });
});
