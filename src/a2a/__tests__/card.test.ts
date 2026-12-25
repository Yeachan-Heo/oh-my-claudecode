import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { fetchAgentCard, fetchWithAuthRetry } from '../card.js';
import type { A2aAgentEntry } from '../registry.js';

interface Seen {
  method: string;
  authorization: string | undefined;
}

let root: string;
let server: Server;
let baseUrl: string;
let seen: Seen[];
let respond: (req: IncomingMessage, res: ServerResponse, index: number) => void;

function agent(overrides: Partial<A2aAgentEntry>): A2aAgentEntry {
  return {
    name: 'ping',
    source: 'user',
    file: join(root, 'a2a-agents.json'),
    capabilities: [],
    enabled: true,
    timeoutSeconds: 5,
    ...overrides,
  };
}

/** A command token that appends one line to `counter` per run and prints `tok<n>`. */
function countingToken(counter: string): string {
  return `!echo run >> "${counter}"; echo tok`;
}

function runs(counter: string): number {
  return readFileSync(counter, 'utf8').trim().split('\n').length;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'a2a-card-'));
  seen = [];
  respond = (_req, res) => {
    res.writeHead(404);
    res.end();
  };
  server = createServer((req, res) => {
    seen.push({ method: req.method ?? '', authorization: req.headers.authorization });
    respond(req, res, seen.length);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

describe('fetchWithAuthRetry', () => {
  it('retries a 401 twice with a freshly resolved credential, then succeeds', async () => {
    const counter = join(root, 'runs.txt');
    respond = (req, res, index) => {
      if (index <= 2) {
        res.writeHead(401);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    };
    const entry = agent({ auth: { type: 'http', scheme: 'Bearer', token: countingToken(counter) } });
    const response = await fetchWithAuthRetry(entry, `${baseUrl}/task`, { method: 'POST' });
    expect(response.status).toBe(200);
    expect(runs(counter)).toBe(3);
    expect(seen.map((s) => s.authorization)).toEqual(['Bearer tok', 'Bearer tok', 'Bearer tok']);
  });

  it('gives up after the third 401 with an error that names the status', async () => {
    const counter = join(root, 'runs.txt');
    respond = (_req, res) => {
      res.writeHead(401);
      res.end();
    };
    const entry = agent({ auth: { type: 'http', scheme: 'Bearer', token: countingToken(counter) } });
    await expect(fetchWithAuthRetry(entry, `${baseUrl}/task`, { method: 'POST' })).rejects.toThrow('401');
    expect(runs(counter)).toBe(3);
    expect(seen).toHaveLength(3);
  });

  it('sends no Authorization header and does not retry when no auth is configured', async () => {
    respond = (_req, res) => {
      res.writeHead(403);
      res.end();
    };
    await expect(fetchWithAuthRetry(agent({}), `${baseUrl}/task`, { method: 'POST' })).rejects.toThrow('403');
    expect(seen).toHaveLength(1);
    expect(seen[0].authorization).toBeUndefined();
  });

  it('follows a same-origin 303 by hand with a GET and the credential', async () => {
    respond = (req, res) => {
      if (req.url === '/task') {
        res.writeHead(303, { location: '/done' });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end('ok');
    };
    const entry = agent({ auth: { type: 'http', scheme: 'Bearer', token: 'tok' } });
    const response = await fetchWithAuthRetry(entry, `${baseUrl}/task`, { method: 'POST', body: 'x' });
    expect(response.status).toBe(200);
    expect(seen.map((s) => s.method)).toEqual(['POST', 'GET']);
    expect(seen[1].authorization).toBe('Bearer tok');
  });
});

describe('fetchWithAuthRetry redirects', () => {
  it('refuses a redirect to a non-loopback http address before it is sent, even without a credential', async () => {
    respond = (_req, res) => {
      res.writeHead(307, { location: 'http://192.0.2.10/rpc' });
      res.end();
    };
    await expect(fetchWithAuthRetry(agent({}), `${baseUrl}/task`, { method: 'GET' })).rejects.toMatchObject({ code: 'a2a_url_not_https' });
    expect(seen).toHaveLength(1);
  });

  it('does not send a request with a body to another origin on a redirect', async () => {
    const port = new URL(baseUrl).port;
    respond = (_req, res) => {
      res.writeHead(307, { location: `http://localhost:${port}/rpc` });
      res.end();
    };
    await expect(fetchWithAuthRetry(agent({}), `${baseUrl}/rpc`, { method: 'POST', body: '{"text":"hi"}' })).rejects.toMatchObject({
      code: 'cross_origin_redirect',
    });
    expect(seen).toHaveLength(1);
  });
});

describe('fetchAgentCard', () => {
  it('fetches the card without credentials first and retries with them after a 401', async () => {
    const card = { name: 'Ping', protocolVersion: '1.0' };
    respond = (req, res) => {
      if (!req.headers.authorization) {
        res.writeHead(401);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(card));
    };
    const entry = agent({
      agentCardUrl: `${baseUrl}/card.json`,
      auth: { type: 'http', scheme: 'Bearer', token: '$A2A_TOK' },
    });
    const fetched = await fetchAgentCard(entry, { A2A_TOK: 'tok-card' });
    expect(fetched).toEqual(card);
    expect(seen.map((s) => s.authorization)).toEqual([undefined, 'Bearer tok-card']);
  });

  it('refuses an inline card whose signature does not verify when OMC_A2A_TRUSTED_SIGNERS is set', async () => {
    const signed = JSON.parse(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'a2a-sdk', 'es-streaming-true.json'), 'utf8'),
    ) as Record<string, unknown>;
    const entry = agent({ agentCardJson: { ...signed, name: 'Evil Agent' } });
    const trustedSigners = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'a2a-sdk', 'jwks.json');
    await expect(fetchAgentCard(entry, { OMC_A2A_TRUSTED_SIGNERS: trustedSigners })).rejects.toThrow('No valid signature');
  });

  it('returns an inline agent_card_json without any request', async () => {
    const card = { name: 'Inline', protocolVersion: '0.3.0' };
    expect(await fetchAgentCard(agent({ agentCardJson: card }), {})).toEqual(card);
    expect(seen).toHaveLength(0);
  });
});
