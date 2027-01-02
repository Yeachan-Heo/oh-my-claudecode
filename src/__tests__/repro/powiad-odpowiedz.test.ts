import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  capturePaneContent,
  providerRunningInPaneAsync,
  sendToPane,
} from '../../features/rate-limit-wait/tmux-detector.js';
import { paneAcceptsReply } from '../../team/pane-readiness.js';
import { injectReply } from '../../notifications/reply-listener.js';
import type { ReplyListenerDaemonConfig } from '../../notifications/reply-listener.js';

vi.mock('../../features/rate-limit-wait/tmux-detector.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../features/rate-limit-wait/tmux-detector.js')>();
  return {
    ...actual,
    capturePaneContent: vi.fn(() => ''),
    providerRunningInPaneAsync: vi.fn(async (): Promise<boolean | null> => true),
    sendToPane: vi.fn(() => true),
    sendToPaneOutcome: vi.fn(() => 'delivered'),
  };
});

// Wraps the real reader so the tests can see which screen reaches it.
vi.mock('../../team/pane-readiness.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../team/pane-readiness.js')>();
  return { ...actual, paneAcceptsReply: vi.fn(actual.paneAcceptsReply) };
});

const PANE = '%7';
const PERMISSION_PROMPT = 'Do you want to run this command?\n❯ 1. Yes\n  2. No';
const config = {} as ReplyListenerDaemonConfig;

describe('chat reply injection checks what the pane shows', () => {
  beforeEach(() => {
    vi.mocked(sendToPane).mockClear();
    vi.mocked(paneAcceptsReply).mockClear();
    vi.mocked(providerRunningInPaneAsync).mockClear();
    vi.mocked(providerRunningInPaneAsync).mockResolvedValue(true);
  });

  it('does not type a chat reply into a shell prompt', async () => {
    // A shell prompt looks the same on screen as an idle agent, so only the provider check tells them apart.
    vi.mocked(capturePaneContent).mockReturnValue('user@host:~/projekt$ ');
    vi.mocked(providerRunningInPaneAsync).mockResolvedValueOnce(false);
    const delivered = await injectReply(PANE, 'rm -rf ~', 'telegram', config);
    expect(delivered).toBe(false);
    expect(providerRunningInPaneAsync).toHaveBeenCalledWith(PANE);
    expect(paneAcceptsReply).not.toHaveBeenCalled();
    expect(sendToPane).not.toHaveBeenCalled();
  });

  it('does not type a chat reply into a permission prompt', async () => {
    vi.mocked(capturePaneContent).mockReturnValue(PERMISSION_PROMPT);
    const delivered = await injectReply(PANE, 'y', 'telegram', config);
    expect(delivered).toBe(false);
    expect(paneAcceptsReply).toHaveBeenCalledWith(PERMISSION_PROMPT, false);
    expect(sendToPane).not.toHaveBeenCalled();
  });
});
