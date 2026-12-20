import { afterEach, describe, expect, it, vi } from 'vitest';
import { LspClient, lspClientManager } from '../client.js';
import { closeLspDaemonConnection } from '../daemon/ensure.js';
import { closeLspOnShutdown } from '../shutdown.js';

vi.mock('../daemon/ensure.js', () => ({
  closeLspDaemonConnection: vi.fn(async (): Promise<void> => undefined),
}));

const SERVER_CONFIG = {
  name: 'test-server',
  command: 'test-lsp',
  args: [],
  extensions: ['.ts'],
  installHint: 'install test-lsp',
};

// The process-wide manager holds the local clients that the local tools start. A client placed there stands for one started
// by a fallback to the local tools.
function startLocalClient(): void {
  const state = lspClientManager as unknown as { clients: Map<string, LspClient> };
  state.clients.set('/tmp:test-server:host', new LspClient('/tmp', SERVER_CONFIG));
}

const closeLease = vi.mocked(closeLspDaemonConnection);

afterEach(() => {
  const state = lspClientManager as unknown as { clients: Map<string, LspClient> };
  state.clients.clear();
  closeLease.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('closeLspOnShutdown', () => {
  it('disconnects a local language server and does not touch the daemon with the switch off', async () => {
    vi.stubEnv('OMC_LSP_DAEMON', '');
    const disconnect = vi.spyOn(LspClient.prototype, 'disconnect').mockResolvedValue();
    startLocalClient();

    await closeLspOnShutdown();

    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(closeLease).not.toHaveBeenCalled();
  });

  it('closes the daemon lease and disconnects the local servers that the fallback started, with the switch on', async () => {
    // With OMC_LSP_DAEMON=1 a daemon that cannot start or attach answers through the local tools, which start their own servers.
    vi.stubEnv('OMC_LSP_DAEMON', '1');
    const disconnect = vi.spyOn(LspClient.prototype, 'disconnect').mockResolvedValue();
    startLocalClient();

    await closeLspOnShutdown();

    expect(closeLease).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('a failing lease close does not stop the local disconnect', async () => {
    vi.stubEnv('OMC_LSP_DAEMON', '1');
    closeLease.mockRejectedValueOnce(new Error('lease close failed'));
    const disconnect = vi.spyOn(LspClient.prototype, 'disconnect').mockResolvedValue();
    startLocalClient();

    await expect(closeLspOnShutdown()).resolves.toBeUndefined();

    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('a failing local disconnect does not stop the lease close', async () => {
    vi.stubEnv('OMC_LSP_DAEMON', '1');
    const disconnect = vi.spyOn(LspClient.prototype, 'disconnect').mockRejectedValueOnce(new Error('disconnect failed'));
    startLocalClient();

    await expect(closeLspOnShutdown()).resolves.toBeUndefined();

    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(closeLease).toHaveBeenCalledTimes(1);
  });
});
