import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import { fileURLToPath } from 'url';
import { LspDaemonUnavailableError } from '../client.js';
import { SharedLspDaemon } from '../ensure.js';
import { CALLER } from './daemon-test-helpers.js';
import { hoverTool, installDaemonTestHooks, listenWith, pathsIn, serve, servers, until } from './daemon-discovery-helpers.js';

installDaemonTestHooks();

describe('LSP daemon shared connection', () => {
  it('a call through the shared daemon returns the tool result', async () => {
    const paths = pathsIn('shared-call');
    const shared = new SharedLspDaemon(() => ({
      paths,
      entryPath: fileURLToPath(import.meta.url),
      spawnDaemon: () => {
        void serve(paths, [hoverTool()]);
      },
    }));

    await expect(shared.call('lsp_hover', { file: 'a.ts' }, CALLER)).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
    await shared.close();
  });

  it('after the daemon stops, the next call starts it again and succeeds', async () => {
    const paths = pathsIn('reconnect');
    let spawns = 0;
    const shared = new SharedLspDaemon(() => ({
      paths,
      entryPath: fileURLToPath(import.meta.url),
      spawnDaemon: () => {
        spawns += 1;
        void serve(paths, [hoverTool()]);
      },
    }));
    await shared.call('lsp_hover', { file: 'a.ts' }, CALLER);
    expect(spawns).toBe(1);

    await servers[0].close();
    // Wait until the client has seen the close, so the next call takes the reconnect path.
    await until(() => (shared as unknown as { sharedConnection: { isClosed: boolean } | null }).sharedConnection?.isClosed === true);

    await expect(shared.call('lsp_hover', { file: 'a.ts' }, CALLER)).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
    expect(spawns).toBe(2);
    await shared.close();
  }, 20_000);
});

describe('LSP daemon failure memo', () => {
  it('a daemon that never listens is started once, and the next call fails at once without a spawn or a wait', async () => {
    const paths = pathsIn('never-listens');
    let spawns = 0;
    const shared = new SharedLspDaemon(() => ({
      paths,
      entryPath: fileURLToPath(import.meta.url),
      spawnDaemon: () => {
        spawns += 1;
      },
    }));

    await expect(shared.call('lsp_hover', { file: 'a.ts' }, CALLER)).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    expect(spawns).toBe(1);

    const started = Date.now();
    await expect(shared.call('lsp_hover', { file: 'a.ts' }, CALLER)).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(spawns).toBe(1);
  }, 20_000);

  it('a minute after a failed start, the next call tries the daemon again', async () => {
    const paths = pathsIn('retry');
    let spawns = 0;
    let clock = 0;
    const shared = new SharedLspDaemon(
      () => ({
        paths,
        entryPath: fileURLToPath(import.meta.url),
        spawnDaemon: () => {
          spawns += 1;
        },
      }),
      () => clock,
    );
    await expect(shared.call('lsp_hover', { file: 'a.ts' }, CALLER)).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    clock += 60_000;
    await expect(shared.call('lsp_hover', { file: 'a.ts' }, CALLER)).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    expect(spawns).toBe(2);
  }, 30_000);

  it('a start that throws before connecting is retried once the memo window has passed', async () => {
    const paths = pathsIn('throws-once');
    const entryPath = fileURLToPath(import.meta.url);
    let clock = 0;
    let optionReads = 0;
    let spawns = 0;
    const shared = new SharedLspDaemon(
      () => {
        optionReads += 1;
        if (optionReads === 1) throw new Error('options broke');
        return {
          paths,
          entryPath,
          spawnDaemon: () => {
            spawns += 1;
            void serve(paths, [hoverTool()]);
          },
        };
      },
      () => clock,
    );

    await expect(shared.call('lsp_hover', { file: 'a.ts' }, CALLER)).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    clock += 60_000;

    await expect(shared.call('lsp_hover', { file: 'a.ts' }, CALLER)).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
    expect(spawns).toBe(1);
    await shared.close();
  }, 20_000);

  it('close during a pending start closes the connection that the start then yields', async () => {
    const paths = pathsIn('close-pending');
    const shared = new SharedLspDaemon(() => ({
      paths,
      entryPath: fileURLToPath(import.meta.url),
      spawnDaemon: () => {
        void serve(paths, [hoverTool()]);
      },
    }));

    const pending = shared.call('lsp_hover', { file: 'a.ts' }, CALLER);
    await shared.close();
    await pending.catch(() => undefined);

    expect(servers).toHaveLength(1);
    await until(() => servers[0].leaseCount() === 0);
  }, 20_000);

  it('a start superseded by close cannot overwrite the connection of a newer start', async () => {
    const oldPaths = pathsIn('superseded-old');
    const newPaths = pathsIn('superseded-new');
    const entryPath = fileURLToPath(import.meta.url);
    let attempts = 0;
    let releaseFirstSpawn: () => void = () => undefined;
    const firstSpawned = new Promise<void>((resolve) => {
      releaseFirstSpawn = resolve;
    });

    const shared = new SharedLspDaemon(() => {
      attempts += 1;
      if (attempts === 1) {
        return {
          paths: oldPaths,
          entryPath,
          spawnDaemon: (endpoint) => {
            releaseFirstSpawn();
            setTimeout(() => {
              void serve({ ...oldPaths, socketPath: endpoint }, [hoverTool()]);
            }, 300);
          },
        };
      }
      return {
        paths: newPaths,
        entryPath,
        spawnDaemon: (endpoint) => {
          void serve({ ...newPaths, socketPath: endpoint }, [hoverTool()]);
        },
      };
    });

    const first = shared.call('lsp_hover', { file: 'a.ts' }, CALLER).catch((error: unknown) => error);
    await firstSpawned;
    const closing = shared.close();
    const second = shared.call('lsp_hover', { file: 'b.ts' }, CALLER);

    await expect(second).resolves.toEqual({ content: [{ type: 'text', text: 'hover /work/b.ts' }] });
    await closing;
    await shared.close();
    await expect(first).resolves.toBeInstanceOf(LspDaemonUnavailableError);
    await until(() => servers.length === 2 && servers.every((server) => server.leaseCount() === 0));
  }, 20_000);

  it('a daemon whose pid is alive but whose socket does not answer fails at once on the next call, with no spawn', async () => {
    const paths = pathsIn('wedged');
    const stop = await listenWith(paths.socketPath, () => undefined);
    fs.writeFileSync(paths.pidPath, JSON.stringify({ pid: process.pid }));
    let spawns = 0;
    const shared = new SharedLspDaemon(() => ({
      paths,
      entryPath: fileURLToPath(import.meta.url),
      spawnDaemon: () => {
        spawns += 1;
      },
    }));
    try {
      await expect(shared.call('lsp_hover', { file: 'a.ts' }, CALLER)).rejects.toThrow(
        'alive but its socket does not answer',
      );
      const started = Date.now();
      await expect(shared.call('lsp_hover', { file: 'a.ts' }, CALLER)).rejects.toBeInstanceOf(LspDaemonUnavailableError);
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(spawns).toBe(0);
    } finally {
      await stop();
    }
  }, 40_000);
});
