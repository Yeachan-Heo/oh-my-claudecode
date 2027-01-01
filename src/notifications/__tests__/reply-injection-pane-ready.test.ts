import { beforeEach, describe, expect, it, vi } from 'vitest';
import { capturePaneContent, providerRunningInPaneAsync, sendToPane } from '../../features/rate-limit-wait/tmux-detector.js';
import { injectReply } from '../reply-listener.js';
import type { ReplyListenerDaemonConfig } from '../reply-listener.js';

vi.mock('../../features/rate-limit-wait/tmux-detector.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../features/rate-limit-wait/tmux-detector.js')>();
  return {
    ...actual,
    providerRunningInPaneAsync: vi.fn(async (): Promise<boolean | null> => true),
    capturePaneContent: vi.fn(() => ''),
    sendToPane: vi.fn(() => true),
    sendToPaneOutcome: vi.fn(() => 'delivered'),
  };
});

const PANE = '%7';
const config = {} as ReplyListenerDaemonConfig;

describe('chat reply injection checks what the pane shows', () => {
  beforeEach(() => {
    vi.mocked(sendToPane).mockClear();
  });

  it('does not type a chat reply into a pane whose agent has exited', async () => {
    vi.mocked(capturePaneContent).mockReturnValue('user@host:~/projekt$ ');
    vi.mocked(providerRunningInPaneAsync).mockResolvedValueOnce(false);
    const delivered = await injectReply(PANE, 'ls', 'telegram', config);
    expect(delivered).toBe(false);
    expect(sendToPane).not.toHaveBeenCalled();
  });

  it('does not type a chat reply when the pane process cannot be told', async () => {
    vi.mocked(capturePaneContent).mockReturnValue('❯ \n');
    vi.mocked(providerRunningInPaneAsync).mockResolvedValueOnce(null);
    const delivered = await injectReply(PANE, 'rm -rf ~', 'telegram', config);
    expect(delivered).toBe(false);
    expect(sendToPane).not.toHaveBeenCalled();
  });

  it('does not type a chat reply into a permission prompt', async () => {
    vi.mocked(capturePaneContent).mockReturnValue(
      'Do you want to run this command?\n❯ 1. Yes\n  2. No\nEsc to cancel',
    );
    const delivered = await injectReply(PANE, 'y', 'telegram', config);
    expect(delivered).toBe(false);
    expect(sendToPane).not.toHaveBeenCalled();
  });
});
