import { once } from 'node:events';
import { connect } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startIngress, type IngressServer } from '../http.js';

const TOKEN = ['ingress', 'upgrade', 'test', 'token'].join('-');
let server: IngressServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

function upgradeRequest(target: string): string {
  return (
    `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
  );
}

/** Sends one upgrade request and resolves once the server has closed that socket. */
async function upgradeAndWaitForClose(port: number, target: string): Promise<void> {
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => undefined);
  // Read the server's answer: a stream that nobody reads never reaches its end, so the close after the server's FIN would not come.
  socket.resume();
  await once(socket, 'connect');
  const closed = once(socket, 'close');
  socket.write(upgradeRequest(target));
  await closed;
}

describe('upgrade requests', () => {
  it('closes only the upgrading socket when the upgrade handler throws', async () => {
    server = await startIngress({
      port: 0,
      token: TOKEN,
      routes: [],
      upgrade: () => {
        throw new Error('bad upgrade');
      },
    });
    await upgradeAndWaitForClose(server.port, '/voice/media/secret');
    const response = await fetch(`http://127.0.0.1:${server.port}/`);
    expect(response.status).toBeLessThan(500);
  });

  it('closes the socket of an address that does not parse and never calls the handler', async () => {
    const upgrade = vi.fn();
    server = await startIngress({ port: 0, token: TOKEN, routes: [], upgrade });
    await upgradeAndWaitForClose(server.port, '//');
    expect(upgrade).not.toHaveBeenCalled();
    const response = await fetch(`http://127.0.0.1:${server.port}/`);
    expect(response.status).toBeLessThan(500);
  });
});
