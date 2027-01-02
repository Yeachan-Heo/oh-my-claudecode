/**
 * The graceful shutdown of the standalone server, with its dependencies replaced by mocks. The order of the cleanup
 * steps and the forced exit are checked here; the real server is covered by the debug standalone-shutdown test.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  onShutdown: undefined as ((signal: string) => Promise<void>) | undefined,
  serverClose: vi.fn(),
  killActiveCodegraphChildren: vi.fn(),
  terminateActiveSshProcesses: vi.fn(),
  terminateActiveGhProcesses: vi.fn(),
  cleanupOwnedBridgeSessions: vi.fn(),
  closeLspOnShutdown: vi.fn(),
  shutdownDebugSessions: vi.fn(),
}));

vi.mock('../../utils/windows-search.js', () => ({ hardenWindowsExeSearch: () => undefined }));
vi.mock('../../../scripts/lib/crash-log.cjs', () => ({ installCrashHandlers: () => undefined }));
vi.mock('@modelcontextprotocol/sdk/server/index.js', () => ({
  Server: class {
    setRequestHandler() {
      return undefined;
    }
    setNotificationHandler() {
      return undefined;
    }
    connect() {
      return Promise.resolve();
    }
    close() {
      return mocks.serverClose();
    }
    sendToolListChanged() {
      return Promise.resolve();
    }
  },
}));
vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({ StdioServerTransport: class {} }));
vi.mock('../standalone-shutdown.js', () => ({
  registerStandaloneShutdownHandlers: (options: { onShutdown: (signal: string) => Promise<void> }) => {
    mocks.onShutdown = options.onShutdown;
    return { shutdown: async () => undefined };
  },
}));
vi.mock('../tool-registry.js', () => ({
  allTools: [],
  buildAllTools: () => [],
  buildListToolsResponse: () => ({ tools: [] }),
  builtinToolNames: () => new Set<string>(),
  getEnabledTools: () => [],
  prepareOnlyToolsProcess: () => undefined,
  standaloneTools: () => [],
}));
vi.mock('../../tools/opt-in-tools.js', () => ({ optInInstructions: () => undefined }));
vi.mock('../../tools/codegraph-tools.js', () => ({ killActiveCodegraphChildren: mocks.killActiveCodegraphChildren }));
vi.mock('../../tools/ssh-tools.js', () => ({ terminateActiveSshProcesses: mocks.terminateActiveSshProcesses }));
vi.mock('../../lib/gh-process.js', () => ({ terminateActiveGhProcesses: mocks.terminateActiveGhProcesses }));
vi.mock('../../lib/ssh-hosts.js', () => ({
  onSshHostsChanged: () => undefined,
  watchSshHostFiles: () => undefined,
}));
vi.mock('../../tools/python-repl/bridge-manager.js', () => ({
  cleanupOwnedBridgeSessions: mocks.cleanupOwnedBridgeSessions,
}));
vi.mock('../../tools/lsp/shutdown.js', () => ({ closeLspOnShutdown: mocks.closeLspOnShutdown }));
vi.mock('../../tools/debug/session.js', () => ({ shutdownDebugSessions: mocks.shutdownDebugSessions }));

async function loadShutdown(): Promise<(signal: string) => Promise<void>> {
  const shutdown = mocks.onShutdown;
  if (!shutdown) throw new Error('the standalone server did not register its shutdown handler');
  return shutdown;
}

beforeAll(async () => {
  // Importing the server starts it: main() connects the mocked transport and registers the shutdown handler.
  await import('../standalone-server.js');
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  mocks.shutdownDebugSessions.mockResolvedValue(undefined);
  mocks.cleanupOwnedBridgeSessions.mockResolvedValue(undefined);
  mocks.closeLspOnShutdown.mockResolvedValue(undefined);
  mocks.serverClose.mockResolvedValue(undefined);
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('standalone server graceful shutdown', () => {
  it('stops the ssh children before the first await, and starts closing the debug sessions right after them', async () => {
    const shutdown = await loadShutdown();
    const pending = shutdown('SIGTERM');
    // Nothing before this point awaits: the ssh children are stopped and the debug close has started.
    expect(mocks.terminateActiveSshProcesses).toHaveBeenCalledTimes(1);
    expect(mocks.shutdownDebugSessions).toHaveBeenCalledTimes(1);
    await pending;

    const sshOrder = mocks.terminateActiveSshProcesses.mock.invocationCallOrder[0];
    const debugOrder = mocks.shutdownDebugSessions.mock.invocationCallOrder[0];
    const bridgeOrder = mocks.cleanupOwnedBridgeSessions.mock.invocationCallOrder[0];
    const lspOrder = mocks.closeLspOnShutdown.mock.invocationCallOrder[0];
    expect(sshOrder).toBeLessThan(debugOrder);
    expect(debugOrder).toBeLessThan(bridgeOrder);
    expect(bridgeOrder).toBeLessThan(lspOrder);
    expect(process.exit).toHaveBeenCalledWith(0);
  });

  it('keeps the ssh, bridge and LSP cleanup when shutdownDebugSessions rejects', async () => {
    mocks.shutdownDebugSessions.mockRejectedValue(new Error('the debug adapter did not answer'));
    const shutdown = await loadShutdown();
    await expect(shutdown('SIGTERM')).resolves.toBeUndefined();

    expect(mocks.terminateActiveSshProcesses).toHaveBeenCalledTimes(1);
    expect(mocks.cleanupOwnedBridgeSessions).toHaveBeenCalledTimes(1);
    expect(mocks.closeLspOnShutdown).toHaveBeenCalledTimes(1);
    expect(mocks.serverClose).toHaveBeenCalledTimes(1);
    expect(process.exit).toHaveBeenCalledWith(0);
  });

  it('runs the bridge, LSP and server cleanup while shutdownDebugSessions has not settled', async () => {
    mocks.shutdownDebugSessions.mockReturnValue(new Promise(() => undefined));
    const shutdown = await loadShutdown();
    void shutdown('SIGTERM');
    for (let i = 0; i < 50; i++) await Promise.resolve();

    expect(mocks.cleanupOwnedBridgeSessions).toHaveBeenCalledTimes(1);
    expect(mocks.closeLspOnShutdown).toHaveBeenCalledTimes(1);
    expect(mocks.serverClose).toHaveBeenCalledTimes(1);
    // The exit waits for the debug close, so the forced exit at the deadline is the only way out while it hangs.
    expect(process.exit).not.toHaveBeenCalled();
  });

  it('stops the ssh children again at the forced exit after 5 s', async () => {
    const shutdown = await loadShutdown();
    await shutdown('SIGTERM');
    expect(mocks.terminateActiveSshProcesses).toHaveBeenCalledTimes(1);

    // The deadline timer of the shutdown is still pending: the normal path exits through process.exit, which is mocked.
    vi.advanceTimersByTime(5_000);
    expect(process.exit).toHaveBeenLastCalledWith(1);
    expect(mocks.terminateActiveSshProcesses).toHaveBeenCalledTimes(2);
  });
});
