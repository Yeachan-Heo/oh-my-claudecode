/* global Headers */
// OpenAI-compatible chat client (scripts/lib/openai-compat-client.mjs) against a loopback HTTP server that stands in for the provider.
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseEndpointRegistry, poolOf } from '../../scripts/lib/endpoint-profiles.mjs';
import { complete, requestBodyOf } from '../../scripts/lib/openai-compat-client.mjs';

const boxes = [];
function box() {
  const root = mkdtempSync(join(tmpdir(), 'openai-compat-'));
  boxes.push(root);
  return { root, hold: join(root, 'state', 'endpoint-hold.json') };
}
afterAll(() => {
  for (const root of boxes) rmSync(root, { recursive: true, force: true });
});

// A loopback server. `respond(entry, res)` answers; every request is recorded with its path, Authorization header and body.
function server(respond) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const entry = { url: req.url, auth: req.headers.authorization ?? null, headers: req.headers, body: raw ? JSON.parse(raw) : null };
      hits.push(entry);
      respond(entry, res);
    });
  });
  return new Promise((resolve) => {
    srv.listen(0, 'localhost', () => resolve({
      port: srv.address().port,
      hits,
      close: () => new Promise((done) => srv.close(done)),
    }));
  });
}

const reply = (res, status, body = {}, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};
const answer = (content) => ({ choices: [{ message: { content } }], model: 'served-model', usage: { total_tokens: 3 } });
const MESSAGES = [{ role: 'user', content: 'hello' }];

function registryOf(port, main = {}, fallback = {}) {
  return parseEndpointRegistry(JSON.stringify({
    primary: 'main',
    fallback: 'fallback',
    profiles: {
      main: { baseUrl: `http://localhost:${port}/v1`, model: 'm-main', keySlots: [1], ...main },
      fallback: { baseUrl: `http://localhost:${port}/fb/v1`, model: 'm-fb', ...fallback },
    },
  }));
}

const KEYS = { OMC_ENDPOINT_KEY_1: 'k1-secret', OMC_ENDPOINT_KEY_2: 'k2-secret' };
const callOf = (srvPort, env, now, holdFile, extra = {}) => ({ pool: poolOf(registryOf(srvPort, extra.main, extra.fallback)), messages: MESSAGES, env, holdFile, now: () => now.t, timeoutMs: 5000 });

describe('chat client: a body read that fails', () => {
  it('a timeout or a dropped connection while the body is read is retriable; a body that is not JSON stays fatal', async () => {
    const b = box();
    const pool = poolOf(registryOf(1));
    const reading = (error) => async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => { throw error; } });
    const timeout = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    for (const error of [timeout, new TypeError('terminated')]) {
      await expect(complete({ pool, messages: MESSAGES, env: KEYS, holdFile: b.hold, fetchImpl: reading(error) })).rejects.toMatchObject({ kind: 'retriable' });
    }
    await expect(complete({ pool, messages: MESSAGES, env: KEYS, holdFile: b.hold, fetchImpl: reading(new SyntaxError('Unexpected token')) })).rejects.toMatchObject({ kind: 'fatal' });
  });
});

describe('chat client: failover and holds', () => {
  it('429 with Retry-After on the primary holds it for that many seconds; the fallback answers; the held profile is skipped and then tried again', async () => {
    const b = box();
    const srv = await server((entry, res) => (entry.url.startsWith('/v1/') ? reply(res, 429, { error: 'slow down' }, { 'retry-after': '120' }) : reply(res, 200, answer('OK'))));
    const now = { t: 1_000_000 };
    try {
      const first = await complete(callOf(srv.port, KEYS, now, b.hold));
      expect(first).toMatchObject({ text: 'OK', profile: 'fallback' });
      const primaryHits = () => srv.hits.filter((hit) => hit.url.startsWith('/v1/')).length;
      expect(primaryHits()).toBe(1);

      now.t += 10_000;
      await complete(callOf(srv.port, KEYS, now, b.hold));
      expect(primaryHits(), 'held: no request to the primary').toBe(1);

      now.t += 111_000;
      const third = await complete(callOf(srv.port, KEYS, now, b.hold));
      expect(third.profile).toBe('fallback');
      expect(primaryHits(), 'after the hold: one more request to the primary').toBe(2);
    } finally {
      await srv.close();
    }
  });

  it('a 429 that names a daily limit holds 30 minutes; a 429 without that text holds 90 seconds; the hold file never holds the key', async () => {
    const b = box();
    let body = '{"error":"busy"}';
    const srv = await server((entry, res) => (entry.url.startsWith('/v1/') ? reply(res, 429, body) : reply(res, 200, answer('OK'))));
    const now = { t: 5_000_000 };
    try {
      await complete(callOf(srv.port, KEYS, now, b.hold));
      expect(Object.values(JSON.parse(readFileSync(b.hold, 'utf8'))).map((entry) => entry.until)).toEqual([now.t + 90_000]);
      expect(readFileSync(b.hold, 'utf8')).not.toContain('k1-secret');

      const daily = box();
      body = '{"error":"Daily limit reached for this key"}';
      await complete(callOf(srv.port, KEYS, now, daily.hold)).catch(() => {});
      expect(Object.values(JSON.parse(readFileSync(daily.hold, 'utf8'))).map((entry) => entry.until)).toEqual([now.t + 1_800_000]);
    } finally {
      await srv.close();
    }
  });

  it('a 400 from the primary is fatal and the fallback gets no request', async () => {
    const b = box();
    const srv = await server((entry, res) => (entry.url.startsWith('/v1/') ? reply(res, 400, { error: 'bad' }) : reply(res, 200, answer('OK'))));
    const now = { t: 1 };
    try {
      await expect(complete(callOf(srv.port, KEYS, now, b.hold))).rejects.toMatchObject({ kind: 'fatal' });
      expect(srv.hits.filter((hit) => hit.url.startsWith('/fb/')).length).toBe(0);
    } finally {
      await srv.close();
    }
  });

  it('two key slots: a 429 on the first key rotates to the second key of the same profile', async () => {
    const b = box();
    const srv = await server((entry, res) => (entry.auth === 'Bearer k1-secret' ? reply(res, 429, { error: 'busy' }) : reply(res, 200, answer('via k2'))));
    const now = { t: 10 };
    try {
      const result = await complete(callOf(srv.port, KEYS, now, b.hold, { main: { keySlots: [1, 2] } }));
      expect(result).toMatchObject({ text: 'via k2', profile: 'main' });
      expect(srv.hits.map((hit) => hit.auth)).toEqual(['Bearer k1-secret', 'Bearer k2-secret']);
    } finally {
      await srv.close();
    }
  });

  it('a redirect is not followed: one request reaches the server and the target gets none', async () => {
    const b = box();
    const srv = await server((entry, res) => {
      if (entry.url === '/v1/chat/completions') reply(res, 302, '', { location: '/elsewhere' });
      else reply(res, 200, answer('followed'));
    });
    const now = { t: 1 };
    try {
      await expect(complete(callOf(srv.port, KEYS, now, b.hold, { fallback: { baseUrl: `http://localhost:${srv.port}/v1` } }))).rejects.toMatchObject({ kind: 'retriable' });
      expect(srv.hits.map((hit) => hit.url)).toEqual(['/v1/chat/completions']);
    } finally {
      await srv.close();
    }
  });

  it('a 200 without a message content is fatal; a 503 is retriable; a request sent to the server carries the stated model and messages', async () => {
    const b = box();
    const srv = await server((entry, res) => {
      if (entry.url.startsWith('/v1/')) reply(res, 200, { choices: [] });
      else reply(res, 503, { error: 'down' });
    });
    const now = { t: 1 };
    try {
      await expect(complete(callOf(srv.port, KEYS, now, b.hold, { fallback: { baseUrl: `http://localhost:${srv.port}/fb/v1` } }))).rejects.toMatchObject({ kind: 'fatal' });
      const body = srv.hits[0].body;
      expect(body).toMatchObject({ model: 'm-main', stream: false, messages: MESSAGES });
    } finally {
      await srv.close();
    }
  });

  it('a 503 from the primary is retriable and the fallback gets no request', async () => {
    const b = box();
    const srv = await server((entry, res) => reply(res, 503, { error: 'down' }));
    const now = { t: 1 };
    try {
      await expect(complete(callOf(srv.port, KEYS, now, b.hold, { fallback: { baseUrl: `http://localhost:${srv.port}/fb/v1` } }))).rejects.toMatchObject({ kind: 'retriable' });
      expect(srv.hits.map((hit) => hit.url)).toEqual(['/v1/chat/completions']);
    } finally {
      await srv.close();
    }
  });

  it('a 401 holds the rejected key for 30 minutes, so a pool that rejects every key says when to retry', async () => {
    const b = box();
    const srv = await server((entry, res) => reply(res, 401, { error: 'bad key' }));
    const now = { t: 1 };
    try {
      await expect(complete(callOf(srv.port, KEYS, now, b.hold, { fallback: { baseUrl: `http://localhost:${srv.port}/fb/v1` } }))).rejects.toMatchObject({ kind: 'exhausted', retryAt: 1 + 30 * 60 * 1000 });
    } finally {
      await srv.close();
    }
  });

  it('when every profile is held the call throws exhausted with the earliest release time', async () => {
    const b = box();
    const srv = await server((entry, res) => reply(res, 429, { error: 'busy' }, { 'retry-after': '60' }));
    const now = { t: 1_000 };
    try {
      await expect(complete(callOf(srv.port, KEYS, now, b.hold, { fallback: { baseUrl: `http://localhost:${srv.port}/fb/v1` } }))).rejects.toMatchObject({ kind: 'exhausted' });
      const before = srv.hits.length;
      const again = await complete(callOf(srv.port, KEYS, now, b.hold, { fallback: { baseUrl: `http://localhost:${srv.port}/fb/v1` } })).catch((error) => error);
      expect(again.kind).toBe('exhausted');
      expect(again.retryAt).toBe(1_000 + 60_000);
      expect(srv.hits.length).toBe(before);
    } finally {
      await srv.close();
    }
  });

  it('a request body carries the model and reasoning effort; the openrouter preset sends fallback models only to openrouter.ai', () => {
    const registry = parseEndpointRegistry(JSON.stringify({
      profiles: {
        host: { preset: 'openrouter', model: ['a', 'b', 'c'], reasoningEffort: 'low' },
        local: { preset: 'openrouter', model: ['a', 'b', 'c'], baseUrl: 'http://localhost:9/v1' },
      },
    }));
    expect(requestBodyOf(registry.profiles.host, MESSAGES)).toMatchObject({ model: 'a', models: ['b', 'c'], reasoning_effort: 'low', stream: false });
    expect(requestBodyOf(registry.profiles.local, MESSAGES)).toEqual({ model: 'a', messages: MESSAGES, stream: false });
  });

  it('the openrouter preset sends its attribution headers', async () => {
    const b = box();
    const srv = await server((entry, res) => reply(res, 200, answer('OK')));
    const now = { t: 1 };
    try {
      const registry = parseEndpointRegistry(JSON.stringify({ primary: 'p', profiles: { p: { preset: 'openrouter', baseUrl: `http://localhost:${srv.port}/v1`, model: 'a' } } }));
      await complete({ pool: poolOf(registry), messages: MESSAGES, env: {}, holdFile: b.hold, now: () => now.t, timeoutMs: 5000 });
      expect(srv.hits[0].headers['x-title']).toBeTruthy();
      expect(srv.hits[0].headers['http-referer']).toBeTruthy();
    } finally {
      await srv.close();
    }
  });
});
