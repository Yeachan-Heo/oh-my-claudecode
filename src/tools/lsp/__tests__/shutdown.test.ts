import { afterEach, describe, expect, it, vi } from 'vitest';
import { LspClient, lspClientManager } from '../client.js';
import { closeLspOnShutdown } from '../shutdown.js';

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

afterEach(() => {
  const state = lspClientManager as unknown as { clients: Map<string, LspClient> };
  state.clients.clear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('closeLspOnShutdown', () => {
  it('disconnects a local language server with the daemon switch off', async () => {
    vi.stubEnv('OMC_LSP_DAEMON', '');
    const disconnect = vi.spyOn(LspClient.prototype, 'disconnect').mockResolvedValue();
    startLocalClient();

    await closeLspOnShutdown();

    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('disconnects a local language server that the local fallback started, even with the daemon switch on', async () => {
    // With OMC_LSP_DAEMON=1 a daemon that cannot start or attach answers through the local tools, which start their own servers.
    vi.stubEnv('OMC_LSP_DAEMON', '1');
    const disconnect = vi.spyOn(LspClient.prototype, 'disconnect').mockResolvedValue();
    startLocalClient();

    await closeLspOnShutdown();

    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
