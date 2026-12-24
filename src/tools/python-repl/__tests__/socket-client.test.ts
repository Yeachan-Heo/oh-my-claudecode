import { afterEach, describe, expect, it, vi } from 'vitest';
import * as net from 'net';

import { sendSocketRequest } from '../socket-client.js';

describe('sendSocketRequest with an invalid tcp: port', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('clears the timeout timer before rejecting the port', async () => {
    vi.useFakeTimers();

    await expect(
      sendSocketRequest('tcp:99999', 'ping', {}, 20)
    ).rejects.toThrow(/Invalid TCP port/);

    // A timer left armed here calls socket.destroy() on an undefined socket.
    expect(() => vi.advanceTimersByTime(100)).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('sendSocketRequest with a multi-byte character split across chunks', () => {
  it('decodes a 4-byte UTF-8 character written in two TCP chunks', async () => {
    const emoji = '\u{1F600}';
    const server = net.createServer((conn) => {
      let buf = '';
      conn.on('data', (chunk) => {
        buf += chunk.toString();
        const nl = buf.indexOf('\n');
        if (nl === -1) return;
        const req = JSON.parse(buf.slice(0, nl));
        const bytes = Buffer.from(
          JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { text: emoji } }) + '\n',
          'utf8'
        );
        // Cut inside the 4-byte sequence F0 9F 98 80 so each chunk holds part of it.
        const cut = bytes.indexOf(0xf0) + 2;
        conn.write(bytes.subarray(0, cut));
        setTimeout(() => conn.write(bytes.subarray(cut)), 50);
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });

    try {
      const { port } = server.address() as net.AddressInfo;
      const result = await sendSocketRequest<{ text: string }>(
        `tcp:${port}`,
        'ping',
        {},
        5000
      );

      expect(result.text).toBe(emoji);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });
});
