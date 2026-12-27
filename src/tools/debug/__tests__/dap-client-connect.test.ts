/**
 * The connection attempt itself must honor the startup deadline. `net.connect` is mocked with a socket that never
 * emits `connect` or `error`, which a full accept backlog can produce on Linux; without the per-attempt timer,
 * spawnDapClient stays pending past CONNECT_TIMEOUT_MS.
 */
import { EventEmitter } from 'events';
import type { Socket } from 'net';
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ socket: null as (EventEmitter & { destroy: ReturnType<typeof vi.fn> }) | null }));

vi.mock('net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('net')>();
  const socket = new EventEmitter() as EventEmitter & { destroy: ReturnType<typeof vi.fn> };
  socket.destroy = vi.fn();
  mocks.socket = socket;
  return { ...actual, connect: () => socket as unknown as Socket };
});

import { spawnDapClient } from '../dap-client.js';

describe('DAP startup connection deadline', () => {
  it(
    'destroys an attempt that never connects before the deadline',
    async () => {
      await expect(
        spawnDapClient({
          name: 'stalled',
          command: process.execPath,
          args: ['-e', 'setInterval(() => {}, 1000)'],
          cwd: process.cwd(),
          connectMode: 'tcp',
        }),
      ).rejects.toThrow('did not accept a connection within');

      expect(mocks.socket?.destroy).toHaveBeenCalled();
    },
    20_000,
  );
});