// Reproduces D06053: injectToLeaderPane sends Ctrl+C to a working leader in cmux and herdr, which
// interrupts its work just to deliver a message. Expected correct behavior: a working leader gets no
// Ctrl+C. Herdr is used because it needs no tmux server identity; herdr calls are mocked.
import { describe, expect, it, vi, beforeEach } from 'vitest';

const herdrMocks = vi.hoisted(() => ({
  capture: vi.fn(async (_paneId: string) => 'Running tool…  (12s · esc to interrupt)\n'),
  sendKey: vi.fn(async (_paneId: string, _key: string) => undefined),
  sendPrompt: vi.fn(async (_paneId: string, _text: string) => undefined),
}));

vi.mock('../../team/herdr-session.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../team/herdr-session.js')>(),
  captureHerdrWorkerPane: herdrMocks.capture,
  herdrSendKey: herdrMocks.sendKey,
  herdrSendPrompt: herdrMocks.sendPrompt,
}));

import { injectToLeaderPane, invokeDirectMailboxEffect } from '../../team/tmux-session.js';

describe('reprobrakteam D06053: leader injection keeps a working leader running', () => {
  beforeEach(() => {
    herdrMocks.capture.mockClear();
    herdrMocks.sendKey.mockClear();
    herdrMocks.sendPrompt.mockClear();
  });

  it('does not send Ctrl+C to a herdr leader that is running a task', async () => {
    const delivered = await injectToLeaderPane('herdr:ws1', 'w1:p1', 'Inbox ready');

    expect(herdrMocks.capture).toHaveBeenCalledWith('w1:p1');
    expect(delivered).toBe(false);
    expect(herdrMocks.sendPrompt).not.toHaveBeenCalled();
    const ctrlC = herdrMocks.sendKey.mock.calls.filter(([, key]) => key === 'ctrl+c');
    expect(ctrlC).toEqual([]);
  });

  it('returns not_attempted for a busy herdr leader, so the caller retries, and sends nothing', async () => {
    const result = await invokeDirectMailboxEffect(
      { provider: 'herdr', providerTarget: 'herdr:ws1', paneId: 'w1:p1', recipientRole: 'leader' } as Parameters<typeof invokeDirectMailboxEffect>[0],
      'Inbox ready',
    );

    expect(result).toEqual({ kind: 'not_attempted', reason: 'leader_busy' });
    expect(herdrMocks.sendPrompt).not.toHaveBeenCalled();
    expect(herdrMocks.sendKey).not.toHaveBeenCalled();
  });
});
