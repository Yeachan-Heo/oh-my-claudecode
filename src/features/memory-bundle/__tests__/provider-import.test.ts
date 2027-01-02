/**
 * Sub-step d: import from Mem0 and Supermemory through their HTTP APIs, tested against a local HTTP server.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryImportFromCommand } from '../../../cli/commands/memory-bundle.js';
import { readAllPages } from '../../../hooks/wiki/storage.js';
import { clearSecurityConfigCache } from '../../../lib/security-config.js';
import { tempDir, writeText } from './test-helpers.js';

interface Recorded { method: string; url: string; body: string; authorization: string }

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
      requests.push({ method: req.method ?? '', url: req.url ?? '', body, authorization: req.headers.authorization ?? '' });
      // Every answer closes its connection. Between two runs of one test the import writes many pages, and the server would drop an idle
      // keep-alive socket in that time; a later request must not be sent on such a socket.
      res.setHeader('connection', 'close');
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
  let previousCwd: string;
  let logged: string[];
  let errored: string[];
  let fakes: Fake[];

  beforeEach(() => {
    project = realpathSync.native(tempDir('omc-provider-project-'));
    // The switch is read from the checkout of the process directory, so the process runs in the test project.
    previousCwd = process.cwd();
    process.chdir(project);
    clearSecurityConfigCache();
    logged = [];
    errored = [];
    fakes = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errored.push(args.map(String).join(' ')); });
  });

  afterEach(async () => {
    await Promise.all(fakes.map((fake) => fake.close()));
    process.chdir(previousCwd);
    clearSecurityConfigCache();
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
    expect(fake.requests[0].authorization).toBe('Token test-key');

    logged.length = 0;
    expect(await memoryImportFromCommand('mem0', options)).toBe(0);
    expect(logged.join('\n')).toContain('written 0, unchanged 403');
  }, 120_000);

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

  it('refuses a Mem0 import, dry run included, when the project file sets disableExternalLLM, before any request is sent', async () => {
    writeText(join(project, '.claude', 'omc.jsonc'), '{"security":{"disableExternalLLM":true}}');
    const fake = await startFake(mem0Handler());
    fakes.push(fake);
    const options = { project, sourceAccount: 'a', user: 'user1', baseUrl: fake.baseUrl, env: key };
    expect(await memoryImportFromCommand('mem0', options)).toBe(1);
    expect(errored.join('\n')).toContain('import from mem0 is refused: security.disableExternalLLM is set');
    expect(await memoryImportFromCommand('mem0', { ...options, dryRun: true })).toBe(1);
    expect(fake.requests).toHaveLength(0);
    expect(await readAllPages(project)).toHaveLength(0);
  });

  it('refuses a Supermemory import when the project file sets disableExternalLLM, before any request is sent', async () => {
    writeText(join(project, '.claude', 'omc.jsonc'), '{"security":{"disableExternalLLM":true}}');
    const fake = await startFake(mem0Handler());
    fakes.push(fake);
    expect(await memoryImportFromCommand('supermemory', {
      project, sourceAccount: 'a', namespace: 'ns1', baseUrl: fake.baseUrl, env: { SUPERMEMORY_API_KEY: 'k' },
    })).toBe(1);
    expect(errored.join('\n')).toContain('import from supermemory is refused: security.disableExternalLLM is set');
    expect(fake.requests).toHaveLength(0);
    expect(await readAllPages(project)).toHaveLength(0);
  });

  it('refuses a Mem0 import when only the process checkout sets disableExternalLLM, not the --project directory', async () => {
    writeText(join(project, '.claude', 'omc.jsonc'), '{"security":{"disableExternalLLM":true}}');
    const other = tempDir('omc-provider-other-');
    const fake = await startFake(mem0Handler());
    fakes.push(fake);
    expect(await memoryImportFromCommand('mem0', { project: other, sourceAccount: 'a', user: 'user1', baseUrl: fake.baseUrl, env: key })).toBe(1);
    expect(errored.join('\n')).toContain('import from mem0 is refused: security.disableExternalLLM is set');
    expect(fake.requests).toHaveLength(0);
    expect(await readAllPages(other)).toHaveLength(0);
  });

  it('refuses a Mem0 import when only the --project directory sets disableExternalLLM, not the process checkout', async () => {
    const other = realpathSync.native(tempDir('omc-provider-other-'));
    writeText(join(other, '.claude', 'omc.jsonc'), '{"security":{"disableExternalLLM":true}}');
    const fake = await startFake(mem0Handler());
    fakes.push(fake);
    expect(await memoryImportFromCommand('mem0', { project: other, sourceAccount: 'a', user: 'user1', baseUrl: fake.baseUrl, env: key })).toBe(1);
    expect(errored.join('\n')).toContain('import from mem0 is refused: security.disableExternalLLM is set');
    expect(fake.requests).toHaveLength(0);
    expect(await readAllPages(other)).toHaveLength(0);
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
    expect(fake.requests[0].authorization).toBe('Bearer k');
  });

  it('skips Mem0 records that are merged, superseded, replaced or expired', async () => {
    const records = [
      { id: 'live', memory: 'live memory', lifecycle_state: 'active', expiration_date: null },
      { id: 'merged', memory: 'merged memory', lifecycle_state: 'merged', expiration_date: null },
      { id: 'superseded', memory: 'superseded memory', lifecycle_state: 'superseded', expiration_date: null },
      { id: 'replaced', memory: 'replaced memory', lifecycle_state: 'active', replaced_by: 'live', expiration_date: null },
      { id: 'expired', memory: 'expired memory', lifecycle_state: 'active', expiration_date: YESTERDAY },
    ];
    const fake = await startFake((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ results: records, count: records.length, next: null }));
    });
    fakes.push(fake);
    expect(await memoryImportFromCommand('mem0', { project, sourceAccount: 'a', user: 'user1', baseUrl: fake.baseUrl, env: key })).toBe(0);
    expect(logged.join('\n')).toContain('fetched 5, skipped 4, written 1');
    const contents = (await readAllPages(project)).map((page) => page.content).join('\n');
    expect(contents).toContain('live memory');
    expect(contents).not.toContain('merged memory');
  });

  it('skips forgotten and superseded Supermemory memories, strips private blocks, and imports documents with --documents', async () => {
    vi.stubEnv('OMC_PRIVATE_TAGS', '1');
    const fake = await startFake((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (new URL(req.url ?? '/', 'http://x').pathname.endsWith('/list/documents')) {
        res.end(JSON.stringify({ documents: [{ id: 'd1', content: 'document body' }] }));
        return;
      }
      res.end(JSON.stringify({
        memories: [
          { id: 'ok', memory: 'kept memory <private>provider-secret</private>', isForgotten: false, isLatest: true },
          { id: 'forgotten', memory: 'forgotten memory', isForgotten: true, isLatest: true },
          { id: 'old', memory: 'superseded memory', isForgotten: false, isLatest: false },
        ],
        pagination: { hasMore: false },
      }));
    });
    fakes.push(fake);
    const options = { project, sourceAccount: 'a', namespace: 'ns1', baseUrl: fake.baseUrl, env: { SUPERMEMORY_API_KEY: 'k' } };
    expect(await memoryImportFromCommand('supermemory', options)).toBe(0);
    expect(logged.join('\n')).toContain('fetched 3, skipped 2, written 1');
    const contents = (await readAllPages(project)).map((page) => page.content).join('\n');
    expect(contents).toContain('kept memory');
    expect(contents).not.toContain('provider-secret');
    expect(contents).not.toContain('forgotten memory');

    logged.length = 0;
    expect(await memoryImportFromCommand('supermemory', { ...options, documents: true })).toBe(0);
    expect(fake.requests.at(-1)?.url).toContain('/ns/ns1/list/documents');
    expect(logged.join('\n')).toContain('written 1');
  });

  it('dry-run fetches and reports, and writes nothing', async () => {
    const fake = await startFake(mem0Handler(3));
    fakes.push(fake);
    expect(await memoryImportFromCommand('mem0', { project, sourceAccount: 'a', user: 'user1', baseUrl: fake.baseUrl, env: key, dryRun: true })).toBe(0);
    expect(logged.join('\n')).toContain('would write 1');
    expect(await readAllPages(project)).toHaveLength(0);
  });
});
