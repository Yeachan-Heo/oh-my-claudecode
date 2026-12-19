/**
 * The JSON-RPC peer of the ACP transport: a handler that throws must not escape the stream listener. A notification handler
 * fails the peer with ACP_PROTOCOL (the pending request is rejected), and a request handler's throw is answered as a JSON-RPC error.
 */
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { JsonRpcPeer } from '../jsonrpc.js';

function peerWith(onNotification: () => void, onRequest: () => Promise<unknown> | unknown = async () => undefined) {
  const input = new PassThrough();
  const output = new PassThrough();
  const written: string[] = [];
  output.on('data', (chunk: Buffer) => written.push(chunk.toString('utf8')));
  const peer = new JsonRpcPeer(
    input,
    output,
    {
      onRequest: async () => onRequest(),
      onNotification: () => onNotification(),
      onFatal: () => undefined,
    },
    0,
  );
  return { input, peer, written };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('JsonRpcPeer handler failures', () => {
  it('fails the peer with ACP_PROTOCOL when a notification handler throws, and rejects the pending request', async () => {
    const { input, peer } = peerWith(() => {
      throw new Error('ENOSPC: no space left on device');
    });
    const pending = peer.request('session/prompt', {});

    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {} })}\n`);

    await expect(pending).rejects.toMatchObject({ code: 'ACP_PROTOCOL' });
  });

  it('fails the peer when a notification has no params and the handler reads them', async () => {
    const { input, peer } = peerWith(() => {
      throw new TypeError("Cannot read properties of undefined (reading 'update')");
    });
    const pending = peer.request('session/prompt', {});

    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update' })}\n`);

    await expect(pending).rejects.toMatchObject({ code: 'ACP_PROTOCOL' });
  });

  it('answers a request whose handler throws with a JSON-RPC error, and the peer stays usable', async () => {
    const { input, peer, written } = peerWith(
      () => undefined,
      () => {
        throw new Error('boom');
      },
    );

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'fs/read_text_file', params: {} })}\n`);
    await tick();

    expect(written.join('')).toContain('"id":7');
    expect(written.join('')).toContain('boom');
    expect(() => peer.notify('session/cancel', {})).not.toThrow();
  });
});
