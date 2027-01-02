/**
 * The connection attempt itself must honor the startup deadline. `net.connect` is mocked with a socket that never
 * emits `connect` or `error`, which a full accept backlog can produce on Linux; without the per-attempt timer,
 * spawnDapClient stays pending past CONNECT_TIMEOUT_MS.
 */
import type { ChildProcess } from 'child_process';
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

import { connectWithRetry, spawnDapClient } from '../dap-client.js';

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

type FakeSocket = EventEmitter & {
  destroy: ReturnType<typeof vi.fn>;
  localPort?: number;
  remotePort?: number;
  localAddress?: string;
  remoteAddress?: string;
};

/** A socket that connects right away. Without ports it stands in for a unix socket. */
function connectingSocket(ports?: { local: number; remote: number }): FakeSocket {
  const socket = new EventEmitter() as FakeSocket;
  socket.destroy = vi.fn();
  if (ports) {
    socket.localPort = ports.local;
    socket.remotePort = ports.remote;
    socket.localAddress = '127.0.0.1';
    socket.remoteAddress = '127.0.0.1';
  }
  setImmediate(() => socket.emit('connect'));
  return socket;
}

const running = { exitCode: null, signalCode: null } as unknown as ChildProcess;

describe('DAP connection to its own port', () => {
  it('does not take a socket connected to its own port as the adapter', async () => {
    // A socket starts connecting as soon as it is made, so each one is made inside open(), when connectWithRetry asks.
    const ports = [
      { local: 45457, remote: 45457 },
      { local: 50001, remote: 45457 },
    ];
    const made: FakeSocket[] = [];
    const open = vi.fn(() => {
      const socket = connectingSocket(ports[made.length]);
      made.push(socket);
      return socket as unknown as Socket;
    });

    const socket = await connectWithRetry(open, running, 'self', 5_000);

    expect(socket).toBe(made[1]);
    expect(made[0].destroy).toHaveBeenCalled();
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('keeps refusing self connections until the connect deadline', async () => {
    const open = vi.fn(() => connectingSocket({ local: 45457, remote: 45457 }) as unknown as Socket);

    await expect(connectWithRetry(open, running, 'self', 300)).rejects.toThrow(
      'did not accept a connection within 300ms',
    );
    expect(open.mock.calls.length).toBeGreaterThan(1);
  });

  it('accepts a socket that has no ports, as a unix socket does', async () => {
    const unix = connectingSocket();
    const open = vi.fn(() => unix as unknown as Socket);

    await expect(connectWithRetry(open, running, 'unix', 5_000)).resolves.toBe(unix);
    expect(unix.destroy).not.toHaveBeenCalled();
  });
});