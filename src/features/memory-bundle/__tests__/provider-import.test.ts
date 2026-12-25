/**
 * Sub-step d: import from Mem0 and Supermemory through their HTTP APIs, tested against a local HTTP server.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryImportFromCommand } from '../../../cli/commands/memory-bundle.js';
import { readAllPages } from '../../../hooks/wiki/storage.js';
import { tempDir } from './test-helpers.js';

interface Recorded { method: string; url: string; body: string }

interface Fake {
  baseUrl: string;
  requests: Recorded[];
  close: () => Promise<void>;
}

async function startFake(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void): Promise<Fake> {
  const requests: Recorded[] = [];
  const server: Server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => { body += chunk; });
    req.on('end', () => {
      requests.push({ method: req.method ?? '', url: req.url ?? '', body });
      handler(req, res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const YESTERDAY = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

/** Mem0 pages of 200, 200 and 5 records; two records of the last page expired yesterday. */
function mem0Handler(total = 405): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const page = Number(url.searchParams.get('page') ?? '1');
    const size = Number(url.searchParams.get('page_size') ?? '200');
    const start = (page - 1) * size;
    const end = Math.min(total, start + size);
    const results = [];
    for (let index = start; index < end; index++) {
      const expiring = index >= total - 2;
      results.push({
        id: `m-${index}`,
        memory: `memory number ${index}`,
        user_id: 'user1',
        expiration_date: expiring ? YESTERDAY : null,
      });
    }
    const next = end < total ? `page-${page + 1}` : null;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ results, count: total, next }));
  };
}

describe('omc memory import --from mem0|supermemory', () => {
  let project: string;
  let logged: string[];
  let errored: string[];
  let fakes: Fake[];

  beforeEach(() => {
    project = tempDir('omc-provider-project-');
    logged = [];
    errored = [];
    fakes = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errored.push(args.map(String).join(' ')); });
  });

  afterEach(async () => {
    await Promise.all(fakes.map((fake) => fake.close()));
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const key = { MEM0_API_KEY: 'test-key' };

  it('imports every live Mem0 record across pages (403 of 405) and a second run writes nothing new', async () => {
    const fake = await startFake(mem0Handler());
    fakes.push(fake);
    const options = { project, sourceAccount: 'a', user: 'user1', baseUrl: fake.baseUrl, env: key };
    expect(await memoryImportFromCommand('mem0', options)).toBe(0);
    expect(logged.join('\n')).toContain('written 403');
    expect((await readAllPages(project)).filter((page) => page.frontmatter.tags.includes('mem0'))).toHaveLength(403);
    expect(fake.requests.every((request) => request.method === 'POST' && request.url.startsWith('/v3/memories/'))).toBe(true);
    expect(JSON.parse(fake.requests[0].body)).toMatchObject({ filters: { user_id: 'user1' }, show_expired: false });

    logged.length = 0;
    expect(await memoryImportFromCommand('mem0', options)).toBe(0);
    expect(logged.join('\n')).toContain('written 0, unchanged 403');
  });

  it('stops after --max-records records', async () => {
    const fake = await startFake(mem0Handler());
    fakes.push(fake);
    expect(await memoryImportFromCommand('mem0', { project, sourceAccount: 'a', user: 'user1', baseUrl: fake.baseUrl, env: key, maxRecords: 10 })).toBe(0);
    expect(logged.join('\n')).toContain('written 10');
    expect((await readAllPages(project))).toHaveLength(10);
  });

  it('fails with a timeout, writes nothing, when the source answers after --timeout-ms', async () => {
    const fake = await startFake((req, res) => {
      setTimeout(() => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ results: [], count: 0, next: null }));
      }, 200);
    });
    fakes.push(fake);
    expect(await memoryImportFromCommand('mem0', { project, sourceAccount: 'a', user: 'user1', baseUrl: fake.baseUrl, env: key, timeoutMs: 50 })).toBe(1);
    expect(errored.join('\n')).toContain('timeout');
    expect(await readAllPages(project)).toHaveLength(0);
  });

  it('refuses a missing key before any request is sent', async () => {
    const fake = await startFake(mem0Handler());
    fakes.push(fake);
    expect(await memoryImportFromCommand('mem0', { project, sourceAccount: 'a', user: 'user1', baseUrl: fake.baseUrl, env: {} })).toBe(1);
    expect(fake.requests).toHaveLength(0);
  });

  it('refuses a Supermemory namespace with a slash before any request is sent', async () => {
    const fake = await startFake(mem0Handler());
    fakes.push(fake);
    expect(await memoryImportFromCommand('supermemory', {
      project, sourceAccount: 'a', namespace: 'a/b', baseUrl: fake.baseUrl, env: { SUPERMEMORY_API_KEY: 'k' },
    })).toBe(1);
    expect(fake.requests).toHaveLength(0);
  });

  it('keeps records with the same ID from two accounts apart', async () => {
    const same = (req: IncomingMessage, res: ServerResponse) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ results: [{ id: 'same-id', memory: 'shared id', user_id: 'user1', expiration_date: null }], count: 1, next: null }));
    };
    const fake = await startFake(same);
    fakes.push(fake);
    expect(await memoryImportFromCommand('mem0', { project, sourceAccount: 'a', user: 'user1', baseUrl: fake.baseUrl, env: key })).toBe(0);
    expect(await memoryImportFromCommand('mem0', { project, sourceAccount: 'b', user: 'user1', baseUrl: fake.baseUrl, env: key })).toBe(0);
    expect(await readAllPages(project)).toHaveLength(2);
  });

  it('imports Supermemory memories page by page with the cursor', async () => {
    const fake = await startFake((req, res) => {
      const cursor = new URL(req.url ?? '/', 'http://x').searchParams.get('cursor');
      res.setHeader('content-type', 'application/json');
      const page = cursor === null ? 1 : 2;
      const memories = Array.from({ length: 2 }, (_, i) => ({
        id: `s-${page}-${i}`, memory: `supermemory ${page} ${i}`, isForgotten: false, isLatest: true,
      }));
      res.end(JSON.stringify({
        memories,
        pagination: { totalItems: 4, hasMore: page === 1, nextCursor: page === 1 ? 'c2' : null },
      }));
    });
    fakes.push(fake);
    expect(await memoryImportFromCommand('supermemory', {
      project, sourceAccount: 'a', namespace: 'ns1', baseUrl: fake.baseUrl, env: { SUPERMEMORY_API_KEY: 'k' },
    })).toBe(0);
    expect(logged.join('\n')).toContain('written 4');
    expect(fake.requests.every((request) => request.url.startsWith('/ns/ns1/list/memories'))).toBe(true);
  });
});
