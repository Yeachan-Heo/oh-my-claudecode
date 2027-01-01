import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getEnabledPlatforms, getNotificationConfig } from '../../../notifications/config.js';
import { dispatchNotifications } from '../../../notifications/dispatcher.js';
import type { NotificationConfig } from '../../../notifications/types.js';
import { ruleNotice } from '../notice.js';

vi.mock('../../../notifications/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../notifications/config.js')>()),
  getNotificationConfig: vi.fn(),
  getEnabledPlatforms: vi.fn(),
}));

vi.mock('../../../notifications/dispatcher.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../notifications/dispatcher.js')>()),
  dispatchNotifications: vi.fn(),
}));

let lines: string[];

const log = (line: string): void => {
  lines.push(line);
};

beforeEach(() => {
  lines = [];
  vi.mocked(getNotificationConfig).mockReturnValue({ enabled: true } as NotificationConfig);
  vi.mocked(getEnabledPlatforms).mockReturnValue(['discord', 'telegram']);
});

describe('ruleNotice', () => {
  it('logs each platform that refused the notice, when none sent it', async () => {
    vi.mocked(dispatchNotifications).mockResolvedValue({
      event: 'script-message',
      results: [
        { platform: 'discord', success: false, error: 'HTTP 500' },
        { platform: 'telegram', success: false, error: 'timeout' },
      ],
      anySuccess: false,
    });

    await ruleNotice('Rule r failed', log);

    expect(lines).toEqual(['[event-rules] notice not sent by any platform: discord: HTTP 500; telegram: timeout']);
  });

  it('logs that no platform was tried when the dispatch sent to none', async () => {
    vi.mocked(dispatchNotifications).mockResolvedValue({ event: 'script-message', results: [], anySuccess: false });

    await ruleNotice('Rule r failed', log);

    expect(lines).toEqual([expect.stringContaining('no platform was tried')]);
  });

  it('logs nothing when a platform sent the notice', async () => {
    vi.mocked(dispatchNotifications).mockResolvedValue({
      event: 'script-message',
      results: [
        { platform: 'discord', success: false, error: 'HTTP 500' },
        { platform: 'telegram', success: true },
      ],
      anySuccess: true,
    });

    await ruleNotice('Rule r failed', log);

    expect(lines).toEqual([]);
  });

  it('logs a dispatch that throws, and does not reject', async () => {
    vi.mocked(dispatchNotifications).mockRejectedValue(new Error('boom'));

    await expect(ruleNotice('Rule r failed', log)).resolves.toBeUndefined();

    expect(lines).toEqual([expect.stringContaining('notice not sent: boom')]);
  });
});
