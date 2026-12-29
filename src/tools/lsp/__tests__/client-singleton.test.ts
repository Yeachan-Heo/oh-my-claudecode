import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('lspClientManager singleton', () => {
  afterEach(async () => {
    const mod = await import('../client.js');
    await mod.disconnectAll();
    vi.resetModules();
  });

  it('reuses the same manager across module reloads in one process', async () => {
    vi.resetModules();
    const firstImport = await import('../client.js');
    const firstManager = firstImport.lspClientManager;

    vi.resetModules();
    const secondImport = await import('../client.js');

    expect(secondImport.lspClientManager).toBe(firstManager);
  });
});

describe('lspClientManager signal cleanup', () => {
  // Only this test's SIGTERM listeners run during emit; the removed ones are restored afterwards.
  async function withoutSigtermListeners(run: () => Promise<void>): Promise<void> {
    const saved = process.listeners('SIGTERM') as Array<() => void>;
    process.removeAllListeners('SIGTERM');
    try {
      await run();
    } finally {
      process.removeAllListeners('SIGTERM');
      for (const listener of saved) process.on('SIGTERM', listener);
    }
  }

  it('registers the signal cleanup when runWithClientLease creates the first client', async () => {
    const { LspClient, LspClientManager } = await import('../client.js');
    await withoutSigtermListeners(async () => {
      vi.spyOn(LspClient.prototype, 'connect').mockResolvedValue(undefined);
      vi.spyOn(LspClient.prototype, 'disconnect').mockResolvedValue(undefined);
      const forceKill = vi.spyOn(LspClient.prototype, 'forceKill').mockImplementation(() => {});
      const manager = new LspClientManager();
      const workspace = mkdtempSync(join(tmpdir(), 'omc-lsp-lease-'));
      try {
        expect(process.listenerCount('SIGTERM')).toBe(0);
        await manager.runWithClientLease(join(workspace, 'a.ts'), async () => undefined);
        expect(process.listenerCount('SIGTERM')).toBe(1);

        process.emit('SIGTERM');
        expect(forceKill).toHaveBeenCalledOnce();
      } finally {
        await manager.disconnectAll();
        vi.restoreAllMocks();
      }
    });
  });

  it('registers no signal listeners at construction; the first server start registers them', async () => {
    const { LspClientManager } = await import('../client.js');
    await withoutSigtermListeners(async () => {
      const before = process.listenerCount('SIGTERM');
      const manager = new LspClientManager({ exitOnSignal: true });
      expect(process.listenerCount('SIGTERM')).toBe(before);

      (manager as unknown as { ensureCleanupHandlers(): void }).ensureCleanupHandlers();
      expect(process.listenerCount('SIGTERM')).toBe(before + 1);
    });
  });

  it('keeps the default: kills the servers and leaves the process running', async () => {
    const { LspClientManager } = await import('../client.js');
    await withoutSigtermListeners(async () => {
      // Spy instead of signalling: process.emit runs the listeners without sending a real signal.
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
      try {
        const manager = new LspClientManager();
        (manager as unknown as { ensureCleanupHandlers(): void }).ensureCleanupHandlers();
        process.emit('SIGTERM');

        expect(kill).not.toHaveBeenCalled();
        expect(process.listenerCount('SIGTERM')).toBe(1);
        await manager.disconnectAll();
      } finally {
        kill.mockRestore();
      }
    });
  });

  it('ends the process with the signal when the option is on and no other listener is left', async () => {
    const { LspClientManager } = await import('../client.js');
    await withoutSigtermListeners(async () => {
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
      try {
        const manager = new LspClientManager({ exitOnSignal: true });
        (manager as unknown as { ensureCleanupHandlers(): void }).ensureCleanupHandlers();
        process.emit('SIGTERM');

        expect(kill).toHaveBeenCalledWith(process.pid, 'SIGTERM');
        await manager.disconnectAll();
      } finally {
        kill.mockRestore();
      }
    });
  });

  it('leaves the signal to another listener when the option is on and one is still registered', async () => {
    const { LspClientManager } = await import('../client.js');
    await withoutSigtermListeners(async () => {
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
      const other = vi.fn();
      process.on('SIGTERM', other);
      try {
        const manager = new LspClientManager({ exitOnSignal: true });
        const client = { forceKill: vi.fn(), disconnect: vi.fn(async () => undefined) };
        (manager as unknown as { clients: Map<string, unknown> }).clients.set('fake-server', client);
        (manager as unknown as { ensureCleanupHandlers(): void }).ensureCleanupHandlers();
        expect(process.listenerCount('SIGTERM')).toBe(2);

        process.emit('SIGTERM');

        expect(client.forceKill).toHaveBeenCalledOnce();
        expect(process.listenerCount('SIGTERM')).toBe(1);
        expect(other).toHaveBeenCalledOnce();
        expect(kill).not.toHaveBeenCalled();
        await manager.disconnectAll();
      } finally {
        process.off('SIGTERM', other);
        kill.mockRestore();
      }
    });
  });
});
