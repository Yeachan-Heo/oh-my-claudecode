import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { startIngress, type IngressServer } from '../http.js';

const TOKEN = 'test-token-0123456789';
const calls: unknown[] = [];

async function start(maxBodyBytes?: number): Promise<IngressServer> {
  return startIngress({
    port: 0,
    token: TOKEN,
    maxBodyBytes,
    routes: [
      {
        method: 'POST',
        path: '/hook/mail',
        handle: async (body) => {
          calls.push(body);
          return { status: 202 };
        },
      },
    ],
  });
}

let server: IngressServer | undefined;

/** Sends raw bytes and returns what the server wrote before it closed the connection. */
function rawExchange(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(text));
    let data = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('the server kept the connection open'));
    }, 2000);
    socket.on('data', (chunk) => (data += chunk));
    socket.on('error', reject);
    socket.on('close', () => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

afterEach(async () => {
  calls.length = 0;
  await server?.close();
  server = undefined;
});

describe('ingress receiver', () => {
  it('answers 401 without the bearer token and 401 with a wrong one, and runs no route', async () => {
    server = await start();
    const url = `http://127.0.0.1:${server.port}/hook/mail`;
    const none = await fetch(url, { method: 'POST', body: '{}' });
    expect(none.status).toBe(401);
    const wrong = await fetch(url, { method: 'POST', body: '{}', headers: { Authorization: 'Bearer nope' } });
    expect(wrong.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it('passes a request with the right token to its route and returns the route status', async () => {
    server = await start();
    const response = await fetch(`http://127.0.0.1:${server.port}/hook/mail`, {
      method: 'POST',
      body: JSON.stringify({ messages: [{ id: 'm1' }] }),
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    });
    expect(response.status).toBe(202);
    expect(calls).toEqual([{ messages: [{ id: 'm1' }] }]);
  });

  it('answers 404 for an unknown path and 405 for another method on a known path', async () => {
    server = await start();
    const headers = { Authorization: `Bearer ${TOKEN}` };
    expect((await fetch(`http://127.0.0.1:${server.port}/nope`, { method: 'POST', body: '{}', headers })).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${server.port}/hook/mail`, { method: 'GET', headers })).status).toBe(405);
  });

  it('refuses a body over the limit with 413 and invalid JSON with 400, without running the route', async () => {
    server = await start(64);
    const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
    const big = await fetch(`http://127.0.0.1:${server.port}/hook/mail`, {
      method: 'POST',
      body: JSON.stringify({ messages: [{ id: 'x'.repeat(200) }] }),
      headers,
    });
    expect(big.status).toBe(413);
    const broken = await fetch(`http://127.0.0.1:${server.port}/hook/mail`, { method: 'POST', body: '{nope', headers });
    expect(broken.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('keeps serving after a client drops the connection in the middle of its body', async () => {
    server = await start();
    await new Promise<void>((resolve) => {
      const socket = connect(server?.port ?? 0, '127.0.0.1', () => {
        socket.write(
          `POST /hook/mail HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"a":1`,
        );
        setTimeout(() => {
          socket.destroy();
          resolve();
        }, 50);
      });
      socket.on('error', () => resolve());
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const response = await fetch(`http://127.0.0.1:${server?.port}/hook/mail`, {
      method: 'POST',
      body: JSON.stringify({ messages: [{ id: 'm2' }] }),
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    });
    expect(response.status).toBe(202);
    expect(calls).toEqual([{ messages: [{ id: 'm2' }] }]);
  });

  it('answers 400 and closes the connection for a target that is not a URL, and keeps serving', async () => {
    server = await start();
    const answer = await rawExchange(server.port, 'GET //[ HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
    expect(answer.startsWith('HTTP/1.1 400 ')).toBe(true);
    expect(answer).toMatch(/\r\nConnection: close\r\n/i);
    const response = await fetch(`http://127.0.0.1:${server.port}/hook/mail`, {
      method: 'POST',
      body: JSON.stringify({ messages: [{ id: 'm3' }] }),
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    });
    expect(response.status).toBe(202);
  });

  it('destroys an upgrade whose target is not a URL, and passes a valid target to the upgrade handler', async () => {
    const paths: string[] = [];
    server = await startIngress({
      port: 0,
      token: TOKEN,
      routes: [{ method: 'POST', path: '/hook/mail', handle: async () => ({ status: 202 }) }],
      upgrade: (pathname, _request, socket) => {
        paths.push(pathname);
        socket.destroy();
      },
    });
    const upgrade = 'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n';
    expect(await rawExchange(server.port, `GET //[ HTTP/1.1\r\nHost: 127.0.0.1\r\n${upgrade}\r\n`)).toBe('');
    expect(paths).toEqual([]);
    await rawExchange(server.port, `GET /ws?x=1 HTTP/1.1\r\nHost: 127.0.0.1\r\n${upgrade}\r\n`);
    expect(paths).toEqual(['/ws']);
    const response = await fetch(`http://127.0.0.1:${server.port}/hook/mail`, {
      method: 'POST',
      body: '{}',
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(response.status).toBe(202);
  });

  it('refuses to start with a bearer route and no token', async () => {
    const route = { method: 'POST' as const, path: '/hook', handle: async () => ({ status: 200 }) };
    await expect(startIngress({ port: 0, token: '', routes: [route] })).rejects.toThrow(/token/);
  });

  it('refuses to start without a token', async () => {
    await expect(startIngress({ port: 0, token: '', routes: [] })).rejects.toThrow(/token/);
  });
});
