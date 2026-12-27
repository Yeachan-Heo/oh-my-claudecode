import { beforeEach, describe, expect, it, vi } from 'vitest';
import { capturePaneContent, sendToPane } from '../../features/rate-limit-wait/tmux-detector.js';
import { injectReply } from '../../notifications/reply-listener.js';
import type { ReplyListenerDaemonConfig } from '../../notifications/reply-listener.js';

vi.mock('../../features/rate-limit-wait/tmux-detector.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../features/rate-limit-wait/tmux-detector.js')>();
  return {
    ...actual,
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

  it('[D05751] does not type a chat reply into a shell prompt', async () => {
    vi.mocked(capturePaneContent).mockReturnValue('user@host:~/projekt$ ');
    const delivered = await injectReply(PANE, 'rm -rf ~', 'telegram', config);
    expect(delivered).toBe(false);
    expect(sendToPane).not.toHaveBeenCalled();
  });

  it('[D05768] does not type a chat reply into a permission prompt', async () => {
    vi.mocked(capturePaneContent).mockReturnValue(
      'Do you want to run this command?\n> 1. Yes\n  2. No',
    );
    const delivered = await injectReply(PANE, 'y', 'telegram', config);
    expect(delivered).toBe(false);
    expect(sendToPane).not.toHaveBeenCalled();
  });
});
