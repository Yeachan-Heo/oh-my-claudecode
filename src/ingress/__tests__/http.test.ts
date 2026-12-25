import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { startIngress, type IngressOptions, type IngressServer } from '../http.js';

const TOKEN = 'test-token-0123456789';
const calls: unknown[] = [];

async function start(maxBodyBytes?: number, upgrade?: IngressOptions['upgrade']): Promise<IngressServer> {
  return startIngress({
    port: 0,
    token: TOKEN,
    maxBodyBytes,
    upgrade,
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

  it('answers 400 to a path that is not a valid URL, and keeps serving', async () => {
    server = await start();
    const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
    const broken = await fetch(`http://127.0.0.1:${server.port}//`, { method: 'POST', body: '{}', headers });
    expect(broken.status).toBe(400);
    const ok = await fetch(`http://127.0.0.1:${server.port}/hook/mail`, { method: 'POST', body: '{}', headers });
    expect(ok.status).toBe(202);
  });

  it('answers 401 to a path that is not a valid URL when the request has no token', async () => {
    server = await start();
    const response = await fetch(`http://127.0.0.1:${server.port}//`, { method: 'POST', body: '{}' });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(calls).toEqual([]);
  });

  it.each([
    ['without a token', '', 'HTTP/1.1 401 Unauthorized'],
    ['with the token', `Authorization: Bearer ${TOKEN}\r\n`, 'HTTP/1.1 400 Bad Request'],
  ])('closes an upgrade %s on a path that is not a valid URL, and keeps serving', async (_name, authorization, statusLine) => {
    const upgraded: string[] = [];
    const running = await start(undefined, (pathname, _request, socket) => {
      upgraded.push(pathname);
      socket.destroy();
    });
    server = running;
    const answer = await new Promise<string>((done, fail) => {
      let data = '';
      const socket = connect(running.port, '127.0.0.1', () => {
        socket.write(`GET // HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${authorization}\r\n`);
      });
      socket.on('data', (chunk) => (data += chunk.toString()));
      socket.on('close', () => done(data));
      socket.on('error', fail);
    });
    expect(answer.split('\r\n')[0]).toBe(statusLine);
    expect(upgraded).toEqual([]);
    const ok = await fetch(`http://127.0.0.1:${running.port}/hook/mail`, {
      method: 'POST',
      body: '{}',
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(ok.status).toBe(202);
  });

  it('keeps serving after a client breaks off in the middle of the body', async () => {
    const running = await start();
    server = running;
    await new Promise<void>((done, fail) => {
      const socket = connect(running.port, '127.0.0.1', () => {
        socket.write(
          `POST /hook/mail HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"messages":`,
        );
        setTimeout(() => {
          socket.destroy();
          done();
        }, 50);
      });
      socket.on('error', fail);
    });
    const response = await fetch(`http://127.0.0.1:${running.port}/hook/mail`, {
      method: 'POST',
      body: '{"messages":[{"id":"m1"}]}',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    });
    expect(response.status).toBe(202);
  });

  it('refuses to start with a bearer route and no token', async () => {
    const route = { method: 'POST' as const, path: '/hook', handle: async () => ({ status: 200 }) };
    await expect(startIngress({ port: 0, token: '', routes: [route] })).rejects.toThrow(/token/);
  });

  it('answers 400 to a path that is not a valid URL, and keeps serving', async () => {
    server = await start();
    const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
    const broken = await fetch(`http://127.0.0.1:${server.port}//`, { method: 'POST', body: '{}', headers });
    expect(broken.status).toBe(400);
    const ok = await fetch(`http://127.0.0.1:${server.port}/hook/mail`, { method: 'POST', body: '{}', headers });
    expect(ok.status).toBe(202);
  });

  it('keeps serving after a client breaks off in the middle of the body', async () => {
    const running = await start();
    server = running;
    await new Promise<void>((done, fail) => {
      const socket = connect(running.port, '127.0.0.1', () => {
        socket.write(
          `POST /hook/mail HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"messages":`,
        );
        setTimeout(() => {
          socket.destroy();
          done();
        }, 50);
      });
      socket.on('error', fail);
    });
    const response = await fetch(`http://127.0.0.1:${running.port}/hook/mail`, {
      method: 'POST',
      body: '{"messages":[{"id":"m1"}]}',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    });
    expect(response.status).toBe(202);
  });

  it('refuses to start without a token', async () => {
    await expect(startIngress({ port: 0, token: '', routes: [] })).rejects.toThrow(/token/);
  });
});
