/**
 * report_stuck notifies the owner only when the agent-stuck entry is explicitly enabled in the notification profile that notify
 * selects. The message names the session and the project, a token in the detail is redacted, and an off-record report with no
 * session id sends nothing. A notice that was not sent frees its slot, so a later report of the same category still reaches the owner.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { homedir } from 'os';
import { basename, join } from 'path';
import { getOmcRoot, getWorktreeRoot } from '../../lib/worktree-paths.js';
import type { NotificationPayload } from '../types.js';

const mockGetNotificationConfig = vi.fn();
const mockDispatch = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ event: 'agent-stuck', results: [], anySuccess: true }));
const presence = { configured: false, state: 'active' };

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  getNotificationConfig: (profileName?: string) => mockGetNotificationConfig(profileName),
}));
vi.mock('../dispatcher.js', () => ({
  dispatchNotifications: (...args: unknown[]) => mockDispatch(...args),
}));
vi.mock('../../lib/presence.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/presence.js')>()),
  presenceGateEnabled: () => false,
  presenceProfilesConfigured: () => presence.configured,
  presenceProfileForState: (state: string) => (state === 'away' ? 'away' : 'active'),
  readPresence: async () => ({ state: presence.state, source: 'test', idleSeconds: 0 }),
}));

const SAVED = {
  OMC_STATE_DIR: process.env.OMC_STATE_DIR,
  OMC_SESSION_ID: process.env.OMC_SESSION_ID,
  OMC_DISCORD: process.env.OMC_DISCORD,
  OMC_NOTIFY_VERBOSITY: process.env.OMC_NOTIFY_VERBOSITY,
  OMC_OFF_RECORD: process.env.OMC_OFF_RECORD,
};
let stateDir: string;

const discordOn = { enabled: true, discord: { enabled: true, webhookUrl: 'https://example.invalid/hook' } };
const withAgentStuck = (enabled: boolean) => ({ ...discordOn, events: { 'agent-stuck': { enabled } } });

beforeEach(() => {
  stateDir = mkdtempSync(join(homedir(), 'agent-stuck-'));
  process.env.OMC_STATE_DIR = stateDir;
  process.env.OMC_SESSION_ID = 's1';
  process.env.OMC_DISCORD = '1';
  delete process.env.OMC_NOTIFY_VERBOSITY;
  delete process.env.OMC_OFF_RECORD;
  mockGetNotificationConfig.mockReset();
  mockDispatch.mockClear();
  presence.configured = false;
  presence.state = 'active';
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

function dispatchedPayload(): NotificationPayload {
  return mockDispatch.mock.calls[0][2] as NotificationPayload;
}

describe('report_stuck notification gate', () => {
  it('sends nothing when only a platform is enabled and the agent-stuck entry is absent', async () => {
    mockGetNotificationConfig.mockReturnValue(discordOn);
    await report();
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it('sends nothing when the agent-stuck entry is disabled', async () => {
    mockGetNotificationConfig.mockReturnValue(withAgentStuck(false));
    await report();
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it('still sends at minimal verbosity, because the event is explicitly enabled', async () => {
    process.env.OMC_NOTIFY_VERBOSITY = 'minimal';
    mockGetNotificationConfig.mockReturnValue({ ...withAgentStuck(true), verbosity: 'minimal' });
    await report();
    expect(mockDispatch).toHaveBeenCalledTimes(1);
  });

  it('reads the entry from the profile notify selects: enabled only in the away profile sends', async () => {
    presence.configured = true;
    presence.state = 'away';
    mockGetNotificationConfig.mockImplementation((profile?: string) => (profile === 'away' ? withAgentStuck(true) : discordOn));
    await report();
    expect(mockDispatch).toHaveBeenCalledTimes(1);
  });

  it('does not send when the selected away profile has no agent-stuck entry, even if the default profile enables it', async () => {
    presence.configured = true;
    presence.state = 'away';
    mockGetNotificationConfig.mockImplementation((profile?: string) => (profile === 'away' ? discordOn : withAgentStuck(true)));
    await report();
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it('frees the slot of a notice that was not delivered, so the next report of the category is sent', async () => {
    mockGetNotificationConfig.mockReturnValue(withAgentStuck(true));
    mockDispatch.mockResolvedValueOnce({ event: 'agent-stuck', results: [], anySuccess: false });
    await report();
    await report();
    expect(mockDispatch).toHaveBeenCalledTimes(2);
  });

  it('sends at most one message per session and category, and a new category is sent', async () => {
    mockGetNotificationConfig.mockReturnValue(withAgentStuck(true));
    const { stuckReportTool } = await import('../../tools/stuck-tools.js');
    await stuckReportTool.handler({ category: 'looping', detail: 'first' });
    await stuckReportTool.handler({ category: 'looping', detail: 'second' });
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    await stuckReportTool.handler({ category: 'task_failure', detail: 'third' });
    expect(mockDispatch).toHaveBeenCalledTimes(2);
  });
});

describe('report_stuck notification message', () => {
  it('names the category, the detail, the session and the project', async () => {
    mockGetNotificationConfig.mockReturnValue(withAgentStuck(true));
    await report();
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    const payload = dispatchedPayload();
    const root = getWorktreeRoot() ?? process.cwd();
    expect(payload.message).toContain('looping');
    expect(payload.message).toContain('same call again');
    expect(payload.message).toContain('Session:** `s1`');
    expect(payload.message).toContain(`**project:** \`${basename(root)}\``);
    expect(payload.sessionId).toBe('s1');
    expect(payload.projectPath).toBe(root);
  });

  it('without OMC_SESSION_ID still sends one message, naming the session unknown', async () => {
    delete process.env.OMC_SESSION_ID;
    mockGetNotificationConfig.mockReturnValue(withAgentStuck(true));
    await report();
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    const payload = dispatchedPayload();
    expect(payload.sessionId).toBe('unknown');
    expect(payload.message).toContain('Session:** `unknown`');
    expect(payload.message).toContain('looping');
  });

  it('redacts a token written in the detail before it reaches the dispatch', async () => {
    mockGetNotificationConfig.mockReturnValue(withAgentStuck(true));
    const token = `ghp_${'a'.repeat(36)}`;
    const { stuckReportTool } = await import('../../tools/stuck-tools.js');
    await stuckReportTool.handler({ category: 'invalid_tool_or_credential', detail: `The push was rejected with ${token}` });
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockDispatch.mock.calls[0])).not.toContain(token);
    expect(dispatchedPayload().message).not.toContain(token);
  });
});

describe('report_stuck off-record', () => {
  it('with OMC_OFF_RECORD=1 and no session id sends nothing, says so in the answer, and keeps the local row', async () => {
    delete process.env.OMC_SESSION_ID;
    process.env.OMC_OFF_RECORD = '1';
    mockGetNotificationConfig.mockReturnValue(withAgentStuck(true));
    const result = await report();
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(result.content[0].text).toContain('Not sent to the owner');
    expect(existsSync(join(getOmcRoot(), 'state', 'stuck-reports.jsonl'))).toBe(true);
  });
});
