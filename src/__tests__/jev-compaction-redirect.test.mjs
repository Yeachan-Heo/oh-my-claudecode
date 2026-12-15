/**
 * A 307 or 308 answer to the compaction request is a failed request: the module does not repeat the request at the
 * address the Location header names, so neither the messages nor the key go there. The host's $.http.fetch is replaced
 * by a transport over the real fetch of Node, so the second address can be checked for requests on the wire.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ACTIVE_ENV, compactOnce, compactRecord, conversation, fakeDollar, jev, load } from './jev-compaction-tail-harness.mjs';

/** A loopback server that reads each request and answers `status`, with a Location header when `location` is given. */
async function listen(status, location) {
  const hits = [];
  const server = createServer((req, res) => {
    const authorization = req.headers.authorization;
    req.resume();
    req.on('end', () => {
      hits.push({ authorization });
      res.writeHead(status, location === undefined ? {} : { location });
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1/systemone`,
    hits,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** The host's $.http.fetch as the module reads it: the request goes out with the init the module wrote, the reply is shaped as the host shapes it. */
function realTransport(sent) {
  return async (url, init) => {
    sent.push({ url, init });
    const reply = await globalThis.fetch(url, init);
    return { ok: reply.ok, status: reply.status, headers: Object.fromEntries(reply.headers), text: await reply.text() };
  };
}

describe('a redirect of the compaction request is a failed request, never followed', () => {
  it.each([307, 308])('a %i from a loopback endpoint: the request fails as http_%i, and the address it names gets no request', async (status) => {
    const elsewhere = await listen(200);
    const redirecting = await listen(status, elsewhere.url);
    try {
      const fake = fakeDollar({ messages: conversation(30), env: { ...ACTIVE_ENV, OMC_JEV_ENDPOINT: redirecting.url } });
      const sent = [];
      fake.$.http.fetch = realTransport(sent);
      const next = async () => ({ messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }] });
      const out = await load()['session.compact'](fake.$, Object.freeze({ trigger: 'auto', messages: conversation(30) }), next);

      expect(sent.length).toBeGreaterThan(0);
      expect(sent.every((call) => call.init.redirect === 'manual')).toBe(true);
      expect(redirecting.hits).toHaveLength(sent.length);
      expect(redirecting.hits.every((hit) => hit.authorization === undefined)).toBe(true);
      expect(elsewhere.hits).toHaveLength(0);
      expect(compactRecord(fake)).toMatchObject({ result: 'fallback', reason: 'jev_error', failure: `http_${status}` });
      expect(compactRecord(fake)).not.toHaveProperty('pause_reason');
      expect(out).toEqual({ messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }] });
    } finally {
      await redirecting.close();
      await elsewhere.close();
    }
  });
});

const REQUESTED = 'https://jev.test/v1/systemone';

/** The answers of a host that followed a redirect itself or hid it: each one is a failed request, and its answer is not read. */
const SHOWS_REDIRECT = {
  'redirected: true': (body) => ({ ...jev(body), redirected: true }),
  'a url other than the requested one': (body) => ({ ...jev(body), url: 'https://elsewhere.test/v1/systemone' }),
  'an opaque redirect (status 0)': () => ({ ok: false, status: 0, type: 'opaqueredirect', headers: {}, text: '' }),
};

describe('an answer that shows a redirect is a failed request, and is not read', () => {
  it.each(Object.keys(SHOWS_REDIRECT))('an answer with %s: the request fails as redirect, and the summary of the host is used', async (name) => {
    const run = await compactOnce(conversation(30), { env: { ...ACTIVE_ENV, OMC_JEV_ENDPOINT: REQUESTED }, respond: SHOWS_REDIRECT[name] });
    expect(run.calls.fetch.length).toBeGreaterThan(0);
    expect(compactRecord(run)).toMatchObject({ result: 'fallback', reason: 'jev_error', failure: 'redirect' });
    expect(compactRecord(run)).not.toHaveProperty('pause_reason');
    expect(run.out).toEqual({ messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }] });
  });

  it.each([
    ['no redirect field', (body) => jev(body)],
    ['the requested url and redirected: false', (body) => ({ ...jev(body), url: REQUESTED, redirected: false })],
  ])('control: an answer with %s is read', async (_name, respond) => {
    const run = await compactOnce(conversation(30), { env: { ...ACTIVE_ENV, OMC_JEV_ENDPOINT: REQUESTED }, respond });
    expect(compactRecord(run)).toMatchObject({ result: 'jev' });
    expect(compactRecord(run)).not.toHaveProperty('failure');
  });
});

// The shared breaker is on, with its directory in a temporary one. A request without a response writes a noresp- line there, and an opened
// breaker writes breaker.json (and its lock): the checks of those files mean something under this setup. The files are the in-memory files of the harness.
async function sharedBreakerRun(respond) {
  const dir = mkdtempSync(join(tmpdir(), 'jev-redirect-breaker-'));
  try {
    return await compactOnce(conversation(30), { env: { ...ACTIVE_ENV, OMC_JEV_ENDPOINT: REQUESTED, OMC_JEV_BREAKER: '1', OMC_JEV_BREAKER_DIR: dir }, respond });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('an answer that shows a redirect writes no line of the shared breaker', () => {
  it.each(Object.keys(SHOWS_REDIRECT))('with the breaker on, an answer with %s writes no noresp- line and opens no breaker', async (name) => {
    const run = await sharedBreakerRun(SHOWS_REDIRECT[name]);
    expect(run.calls.fetch.length).toBeGreaterThan(0);
    expect(compactRecord(run)).toMatchObject({ result: 'fallback', reason: 'jev_error', failure: 'redirect' });
    expect([...run.files.keys()].filter((path) => /noresp-|breaker\.json/.test(path))).toEqual([]);
  });

  it('control: the same setup writes a noresp- line for an answer that never came, so the check above can see one', async () => {
    const run = await sharedBreakerRun(() => { throw new Error('no answer'); });
    expect(run.calls.fetch.length).toBeGreaterThan(0);
    expect([...run.files.keys()].filter((path) => /noresp-/.test(path))).not.toHaveLength(0);
  });
});
