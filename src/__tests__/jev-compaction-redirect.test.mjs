/**
 * A 307 or 308 answer to the compaction request is a failed request: the module does not repeat the request at the
 * address the Location header names, so neither the messages nor the key go there. The host's $.http.fetch is replaced
 * by a transport over the real fetch of Node, so the second address can be checked for requests on the wire.
 */

import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { ACTIVE_ENV, compactRecord, conversation, fakeDollar, load } from './jev-compaction-tail-harness.mjs';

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
    const reply = await fetch(url, init);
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
      expect(out).toEqual({ messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }] });
    } finally {
      await redirecting.close();
      await elsewhere.close();
    }
  });
});
