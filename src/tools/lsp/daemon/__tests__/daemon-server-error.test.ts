import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as net from 'net';
import { createDaemonTestHarness } from './daemon-test-helpers.js';

const netControl = vi.hoisted(() => ({ servers: [] as net.Server[] }));

vi.mock('net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('net')>();
  return {
    ...actual,
    createServer: ((...args: Parameters<typeof actual.createServer>) => {
      const server = actual.createServer(...args);
      netControl.servers.push(server);
      return server;
    }) as typeof actual.createServer,
  };
});

const harness = createDaemonTestHarness();
const { pathsIn, hoverTool, serve, connect } = harness;

beforeEach(() => {
  netControl.servers = [];
  harness.setup();
});

afterEach(async () => {
  netControl.servers = [];
  await harness.cleanup();
});

describe('LSP daemon post-listen server errors', () => {
  it('logs an error after startup while keeping calls and shutdown working', async () => {
    const paths = pathsIn('post-listen-error');
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const server = await serve(paths, [hoverTool()], undefined);
      const listeningServer = netControl.servers.at(-1);
      expect(listeningServer).toBeDefined();

      listeningServer!.emit('error', new Error('post-listen failure'));
      expect(errorLog).toHaveBeenCalledWith('LSP daemon server error: post-listen failure');

      const connection = await connect(paths);
      await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
        content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
      });

      await server.close();
      expect(fs.existsSync(paths.socketPath)).toBe(false);
      expect(fs.existsSync(paths.pidPath)).toBe(false);
      expect(errorLog).toHaveBeenCalledTimes(1);
    } finally {
      errorLog.mockRestore();
    }
  });
});
