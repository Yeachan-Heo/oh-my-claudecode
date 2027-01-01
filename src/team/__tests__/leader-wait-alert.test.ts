import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotificationConfig } from '../../notifications/types.js';

const mocks = vi.hoisted(() => ({
  getNotificationConfig: vi.fn(),
  getEnabledPlatforms: vi.fn(),
  isOffRecordEgress: vi.fn(),
  dispatchNotifications: vi.fn(),
  chatOutboxEnabled: vi.fn(),
  queueFailedChats: vi.fn(),
  ensureChatWorker: vi.fn(),
}));

vi.mock('../../notifications/config.js', () => ({
  getNotificationConfig: mocks.getNotificationConfig,
  getEnabledPlatforms: mocks.getEnabledPlatforms,
}));
vi.mock('../../../scripts/lib/off-record-gate.mjs', () => ({
  isOffRecordEgress: mocks.isOffRecordEgress,
}));
vi.mock('../../notifications/dispatcher.js', () => ({
  dispatchNotifications: mocks.dispatchNotifications,
}));
vi.mock('../../notifications/chat-outbox.js', () => ({
  chatOutboxEnabled: mocks.chatOutboxEnabled,
  queueFailedChats: mocks.queueFailedChats,
  ensureChatWorker: mocks.ensureChatWorker,
}));

import { alertBlockedLeader } from '../leader-wait-alert.js';

const CONFIG = { enabled: true, telegram: { enabled: true } } as unknown as NotificationConfig;
const DRAFT_TEXT = 'A team message is waiting: the leader panel has unsent text. Send it or clear it.';
const COPY_TEXT = 'A team message is waiting: the leader panel is in copy mode. Press q to leave it.';
const SENT = { event: 'script-message', results: [{ platform: 'telegram', success: true }] };
const FAILED_RETRYABLE = {
  event: 'script-message',
  results: [{ platform: 'telegram', success: false, error: 'timeout', retry: { kind: 'network' } }],
};

let savedNotify: string | undefined;
let savedSession: string | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  savedNotify = process.env.OMC_NOTIFY;
  savedSession = process.env.CLAUDE_CODE_SESSION_ID;
  delete process.env.OMC_NOTIFY;
  process.env.CLAUDE_CODE_SESSION_ID = 'session-1';
  mocks.getNotificationConfig.mockReturnValue(CONFIG);
  mocks.getEnabledPlatforms.mockReturnValue(['telegram']);
  mocks.isOffRecordEgress.mockReturnValue(false);
  mocks.dispatchNotifications.mockResolvedValue(SENT);
  mocks.chatOutboxEnabled.mockReturnValue(false);
});

afterEach(() => {
  if (savedNotify === undefined) delete process.env.OMC_NOTIFY;
  else process.env.OMC_NOTIFY = savedNotify;
  if (savedSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
  else process.env.CLAUDE_CODE_SESSION_ID = savedSession;
});

describe('alertBlockedLeader: sends nothing', () => {
  it('when OMC_NOTIFY is 0', async () => {
    process.env.OMC_NOTIFY = '0';
    await alertBlockedLeader('leader_draft_pending');
    expect(mocks.dispatchNotifications).not.toHaveBeenCalled();
  });

  it('when there is no notification config', async () => {
    mocks.getNotificationConfig.mockReturnValue(null);
    await alertBlockedLeader('pane_in_copy_mode');
    expect(mocks.dispatchNotifications).not.toHaveBeenCalled();
  });

  it('when the session is off-record', async () => {
    mocks.isOffRecordEgress.mockReturnValue(true);
    await alertBlockedLeader('leader_draft_pending');
    expect(mocks.isOffRecordEgress).toHaveBeenCalledWith({ sessionId: 'session-1' });
    expect(mocks.dispatchNotifications).not.toHaveBeenCalled();
  });

  it('when no platform is enabled for script messages', async () => {
    mocks.getEnabledPlatforms.mockReturnValue([]);
    await alertBlockedLeader('leader_draft_pending');
    expect(mocks.getEnabledPlatforms).toHaveBeenCalledWith(CONFIG, 'script-message');
    expect(mocks.dispatchNotifications).not.toHaveBeenCalled();
  });
});

describe('alertBlockedLeader: sends one notice', () => {
  it('sends the draft text for leader_draft_pending', async () => {
    await alertBlockedLeader('leader_draft_pending');
    expect(mocks.dispatchNotifications).toHaveBeenCalledTimes(1);
    const [config, event, payload] = mocks.dispatchNotifications.mock.calls[0];
    expect(config).toBe(CONFIG);
    expect(event).toBe('script-message');
    expect(payload).toMatchObject({ event: 'script-message', sessionId: 'omc-team', message: DRAFT_TEXT });
  });

  it('sends the copy-mode text for pane_in_copy_mode', async () => {
    await alertBlockedLeader('pane_in_copy_mode');
    expect(mocks.dispatchNotifications).toHaveBeenCalledTimes(1);
    expect(mocks.dispatchNotifications.mock.calls[0][2]).toMatchObject({ message: COPY_TEXT });
  });

  it('does not throw when the dispatch throws', async () => {
    mocks.dispatchNotifications.mockRejectedValue(new Error('network down'));
    await expect(alertBlockedLeader('leader_draft_pending')).resolves.toBeUndefined();
  });

  it('does not throw when the config cannot be read', async () => {
    mocks.getNotificationConfig.mockImplementation(() => {
      throw new Error('bad config');
    });
    await expect(alertBlockedLeader('pane_in_copy_mode')).resolves.toBeUndefined();
    expect(mocks.dispatchNotifications).not.toHaveBeenCalled();
  });
});

describe('alertBlockedLeader: chat outbox', () => {
  it('queues a failed retryable chat send and starts the worker when the outbox is on', async () => {
    mocks.chatOutboxEnabled.mockReturnValue(true);
    mocks.dispatchNotifications.mockResolvedValue(FAILED_RETRYABLE);
    await alertBlockedLeader('leader_draft_pending');
    const payload = mocks.dispatchNotifications.mock.calls[0][2];
    expect(mocks.queueFailedChats).toHaveBeenCalledWith(CONFIG, 'script-message', payload, undefined, FAILED_RETRYABLE.results);
    expect(mocks.ensureChatWorker).toHaveBeenCalledTimes(1);
  });

  it('does not touch the queue when the outbox is off', async () => {
    mocks.dispatchNotifications.mockResolvedValue(FAILED_RETRYABLE);
    await alertBlockedLeader('leader_draft_pending');
    expect(mocks.queueFailedChats).not.toHaveBeenCalled();
    expect(mocks.ensureChatWorker).not.toHaveBeenCalled();
  });
});
