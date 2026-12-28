import { afterEach, describe, expect, it } from 'vitest';
import { startIngress, type IngressServer } from '../http.js';

describe('ingress routes that check their own signature', () => {
  let server: IngressServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it('serves a signature route with no bearer token, and gives a form body as a record', async () => {
    server = await startIngress({
      port: 0,
      routes: [
        {
          method: 'POST',
          path: '/form',
          auth: 'signature',
          body: 'form',
          handle: async (body, request) => ({
            status: 200,
            body: `${JSON.stringify(body)}|${request.target}`,
            contentType: 'text/plain',
          }),
        },
      ],
    });
    const response = await fetch(`http://127.0.0.1:${server.port}/form?callId=c1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'To=%2B48500000000&Digits=1',
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"To":"+48500000000","Digits":"1"}|/form?callId=c1');
  });

  it('gives a raw route the body text exactly as it arrived', async () => {
    const seen: string[] = [];
    server = await startIngress({
      port: 0,
      routes: [
        {
          method: 'POST',
          path: '/raw',
          auth: 'signature',
          body: 'raw',
          handle: async (body) => {
            seen.push(body as string);
            return { status: 200 };
          },
        },
      ],
    });
    const payload = '{"data":{"event_type":"call.answered"}}';
    const response = await fetch(`http://127.0.0.1:${server.port}/raw`, { method: 'POST', body: payload });
    expect(response.status).toBe(200);
    expect(seen).toEqual([payload]);
  });

  it('keeps the bearer check for routes that do not sign, and refuses a short token at start', async () => {
    await expect(
      startIngress({
        port: 0,
        token: 'short',
        routes: [{ method: 'POST', path: '/hook', handle: async () => ({ status: 200 }) }],
      }),
    ).rejects.toThrow('ingress token must be at least 16 characters');

    server = await startIngress({
      port: 0,
      token: 'a-token-of-16-plus',
      routes: [
        { method: 'POST', path: '/hook', handle: async () => ({ status: 202 }) },
        { method: 'POST', path: '/sig', auth: 'signature', handle: async () => ({ status: 200 }) },
      ],
    });
    const refused = await fetch(`http://127.0.0.1:${server.port}/hook`, { method: 'POST', body: '{}' });
    expect(refused.status).toBe(401);
    const accepted = await fetch(`http://127.0.0.1:${server.port}/hook`, {
      method: 'POST',
      headers: { Authorization: 'Bearer a-token-of-16-plus', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(accepted.status).toBe(202);
    const signed = await fetch(`http://127.0.0.1:${server.port}/sig`, { method: 'POST', body: '{}' });
    expect(signed.status).toBe(200);
  });
});
