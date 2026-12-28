// Reproduces D06053: injectToLeaderPane sent Ctrl+C to a leader that was running a task in cmux and
// herdr, which interrupted its work just to deliver a message. A busy leader now gets the message
// once, through sendToWorker, and no Ctrl+C. Herdr and cmux calls are mocked.
import { describe, expect, it, vi, beforeEach } from 'vitest';

const BUSY_SCREEN = 'Running tool…  (12s · esc to interrupt)\n';
const IDLE_SCREEN = 'Ready for input\n';

const screens = vi.hoisted(() => ({
  herdr: 'Running tool…  (12s · esc to interrupt)\n',
  cmux: 'Running tool…  (12s · esc to interrupt)\n',
}));

const herdrMocks = vi.hoisted(() => ({
  capture: vi.fn(async (_paneId: string) => screens.herdr),
  sendKey: vi.fn(async (_paneId: string, _key: string) => undefined),
  sendPrompt: vi.fn(async (_paneId: string, _text: string) => undefined),
}));

const cmuxMocks = vi.hoisted(() => ({
  capture: vi.fn(async (_surfaceId: string) => screens.cmux),
  sendKey: vi.fn(async (_surfaceId: string, _key: string) => undefined),
  sendSurface: vi.fn(async (_surfaceId: string, _text: string) => undefined),
}));

vi.mock('../../team/herdr-session.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../team/herdr-session.js')>(),
  captureHerdrWorkerPane: herdrMocks.capture,
  herdrSendKey: herdrMocks.sendKey,
  herdrSendPrompt: herdrMocks.sendPrompt,
}));

vi.mock('../../team/cmux.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../team/cmux.js')>(),
  cmuxCaptureSurface: cmuxMocks.capture,
  cmuxSendSurfaceKey: cmuxMocks.sendKey,
  cmuxSendSurface: cmuxMocks.sendSurface,
}));

import { injectToLeaderPane } from '../../team/tmux-session.js';

async function inCmuxContext<T>(fn: () => Promise<T>): Promise<T> {
  const previousTmux = process.env.TMUX;
  const previousSurface = process.env.CMUX_SURFACE_ID;
  delete process.env.TMUX;
  process.env.CMUX_SURFACE_ID = 'surface-leader-1';
  try {
    return await fn();
  } finally {
    if (previousTmux === undefined) delete process.env.TMUX;
    else process.env.TMUX = previousTmux;
    if (previousSurface === undefined) delete process.env.CMUX_SURFACE_ID;
    else process.env.CMUX_SURFACE_ID = previousSurface;
  }
}

describe('D06053: leader injection keeps a working leader running', () => {
  beforeEach(() => {
    screens.herdr = BUSY_SCREEN;
    screens.cmux = BUSY_SCREEN;
    for (const mock of [
      herdrMocks.capture,
      herdrMocks.sendKey,
      herdrMocks.sendPrompt,
      cmuxMocks.capture,
      cmuxMocks.sendKey,
      cmuxMocks.sendSurface,
    ]) {
      mock.mockClear();
    }
  });

  it('sends a message to a busy herdr leader once and sends no Ctrl+C', async () => {
    const delivered = await injectToLeaderPane('herdr:ws1', 'w1:p1', 'Inbox ready');

    expect(delivered).toBe(true);
    expect(herdrMocks.sendPrompt.mock.calls.filter(([, text]) => text.includes('Inbox ready'))).toHaveLength(1);
    expect(herdrMocks.sendKey.mock.calls.filter(([, key]) => /^ctrl\+c$/i.test(key))).toEqual([]);
  });

  it('sends a message to a free herdr leader once and sends no key', async () => {
    screens.herdr = IDLE_SCREEN;

    const delivered = await injectToLeaderPane('herdr:ws1', 'w1:p1', 'Inbox ready');

    expect(delivered).toBe(true);
    expect(herdrMocks.sendPrompt.mock.calls.filter(([, text]) => text.includes('Inbox ready'))).toHaveLength(1);
    expect(herdrMocks.sendKey).not.toHaveBeenCalled();
  });

  it('sends a message to a busy cmux leader once and sends no Ctrl+C', async () => {
    await inCmuxContext(() => injectToLeaderPane('cmux:workspace', 'surface-leader-1', 'Inbox ready'));

    expect(cmuxMocks.sendSurface.mock.calls.filter(([, text]) => text.includes('Inbox ready'))).toHaveLength(1);
    expect(cmuxMocks.sendKey.mock.calls.filter(([, key]) => /^c-c$/i.test(key))).toEqual([]);
  });

  it('sends a message to a free cmux leader once and sends no Ctrl+C', async () => {
    screens.cmux = IDLE_SCREEN;

    await inCmuxContext(() => injectToLeaderPane('cmux:workspace', 'surface-leader-1', 'Inbox ready'));

    expect(cmuxMocks.sendSurface.mock.calls.filter(([, text]) => text.includes('Inbox ready'))).toHaveLength(1);
    expect(cmuxMocks.sendKey.mock.calls.filter(([, key]) => /^c-c$/i.test(key))).toEqual([]);
  });
});
