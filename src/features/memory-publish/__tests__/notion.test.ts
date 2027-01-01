/**
 * The Notion sink against a fake Notion API served by node:http: the schema check and property creation, the dedupe by Export Key,
 * retries and stops by status, the 100-block batches with an archive when a batch fails, the length caps, the database id from a URL,
 * the token kept out of the log and the result, and the security switch: every send goes through the egress of the entry, and under the
 * switch the entry is held, loopback included.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryEgress, type MemoryEgress } from '../../../../scripts/lib/memory-egress.mjs';
import { createNotionSink, NOTION_BLOCK_BATCH, NOTION_MAX_PROPERTY_CHARS, normalizeNotionDatabaseId } from '../notion.js';
import { projectSegment, type PublishEntry } from '../queue.js';

const TOKEN = 'ntn_secret_token_for_the_test';
const DATABASE = '0123456789abcdef0123456789abcdef';

interface Recorded { method: string; path: string; body: unknown }

type Responder = (request: Recorded) => { status: number; body?: unknown; headers?: Record<string, string> };

let server: Server;
let origin: string;
let requests: Recorded[];
let responder: Responder;
// The directory of the egress: its switch file is written here, and the remote fetch is a stub that passes to the local fake API.
let work: string;
let fetchSpy: ReturnType<typeof makeFetch>;
let egress: MemoryEgress;

const SWITCH = '{ "security": { "disableExternalLLM": true } }';

function makeFetch() {
  return vi.fn((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => fetch(input, init));
}

function setSwitch(): void {
  mkdirSync(join(work, '.claude'), { recursive: true });
  writeFileSync(join(work, '.claude', 'omc.jsonc'), SWITCH);
}

function clearSwitch(): void {
  rmSync(join(work, '.claude', 'omc.jsonc'), { force: true });
}

const FULL_SCHEMA = {
  Name: { type: 'title' },
  'Export Key': { type: 'rich_text' },
  Type: { type: 'select' },
  Project: { type: 'select' },
  Concepts: { type: 'multi_select' },
  Sources: { type: 'rich_text' },
  Created: { type: 'date' },
};

function defaultResponder(request: Recorded): { status: number; body?: unknown } {
  if (request.method === 'GET' && request.path === `/v1/databases/${DATABASE}`) return { status: 200, body: { properties: FULL_SCHEMA } };
  if (request.method === 'POST' && request.path === `/v1/databases/${DATABASE}/query`) return { status: 200, body: { results: [] } };
  if (request.method === 'POST' && request.path === '/v1/pages') return { status: 200, body: { id: 'page-1' } };
  if (request.method === 'PATCH' && request.path.startsWith('/v1/blocks/')) return { status: 200, body: { results: [] } };
  if (request.method === 'GET' && request.path.startsWith('/v1/blocks/')) return { status: 200, body: { results: [{ id: 'block-1' }], has_more: false } };
  return { status: 200, body: {} };
}

function entry(overrides: Partial<PublishEntry> = {}): PublishEntry {
  return {
    project: '/work/demo',
    key: 'auth.md',
    kind: 'wiki',
    title: 'Auth',
    body: 'One paragraph.\n',
    tags: ['auth'],
    sources: ['session-1'],
    created: '2026-12-18T00:00:00.000Z',
    sinks: ['notion'],
    ...overrides,
  };
}

function sinkFor(options: { autoCreate?: boolean; sleep?: (ms: number) => Promise<void>; egressFor?: (entry: PublishEntry) => MemoryEgress } = {}) {
  return createNotionSink({
    token: TOKEN,
    databaseId: DATABASE,
    sourceId: 'source-1',
    autoCreateProperties: options.autoCreate ?? true,
    baseUrl: `${origin}/v1`,
    minIntervalMs: 0,
    sleep: options.sleep ?? (async () => {}),
    egressFor: options.egressFor ?? (() => egress),
  });
}

/** Every request that changes Notion: not a GET, and not the POST that looks a page up by its key, which only reads. */
function writes(): Recorded[] {
  return requests.filter(request => request.method !== 'GET' && request.path !== `/v1/databases/${DATABASE}/query`);
}

beforeEach(async () => {
  requests = [];
  responder = defaultResponder;
  work = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-notion-egress-')));
  fetchSpy = makeFetch();
  // The user configuration is kept out of the test, so no config of this machine applies.
  egress = createMemoryEgress({
    cwd: work,
    gitTop: null,
    anchor: work,
    root: work,
    memoryRoot: null,
    locationUnknown: false,
    env: { XDG_CONFIG_HOME: join(work, 'config'), APPDATA: join(work, 'config') },
    fetchImpl: fetchSpy,
  });
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8'); });
    req.on('end', () => {
      const request: Recorded = {
        method: req.method ?? '',
        path: req.url ?? '',
        body: raw ? JSON.parse(raw) : undefined,
      };
      requests.push(request);
      const answer = responder(request);
      res.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers });
      res.end(JSON.stringify(answer.body ?? {}));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(work, { recursive: true, force: true });
});

describe('notion sink', () => {
  it('adds a missing Export Key property with a PATCH on the database', async () => {
    responder = request => (request.method === 'GET' && request.path === `/v1/databases/${DATABASE}`)
      ? { status: 200, body: { properties: { ...FULL_SCHEMA, 'Export Key': undefined } } }
      : defaultResponder(request);
    expect(await sinkFor().publish(entry())).toEqual({ kind: 'done' });
    const patch = requests.find(request => request.method === 'PATCH' && request.path === `/v1/databases/${DATABASE}`);
    expect(patch?.body).toMatchObject({ properties: { 'Export Key': { rich_text: {} } } });
  });

  it('creates the page when the query finds nothing', async () => {
    expect(await sinkFor().publish(entry())).toEqual({ kind: 'done' });
    expect(writes().filter(request => request.path === '/v1/pages')).toHaveLength(1);
  });

  it('keys the page by source, project and entry, and filters the lookup on that key', async () => {
    const expected = `source-1:${projectSegment('/work/demo')}:auth.md`;
    expect(await sinkFor().publish(entry())).toEqual({ kind: 'done' });
    const query = requests.find(request => request.path === `/v1/databases/${DATABASE}/query`);
    expect(query?.body).toMatchObject({ filter: { property: 'Export Key', rich_text: { equals: expected } } });
    const page = writes().find(request => request.path === '/v1/pages')?.body as { properties: Record<string, { rich_text?: Array<{ text: { content: string } }> }> };
    expect(page.properties['Export Key'].rich_text?.[0].text.content).toBe(expected);
  });

  it('does not create a second page for the same key', async () => {
    responder = request => (request.method === 'POST' && request.path === `/v1/databases/${DATABASE}/query`)
      ? { status: 200, body: { results: [{ id: 'existing' }] } }
      : defaultResponder(request);
    expect(await sinkFor().publish(entry())).toEqual({ kind: 'done' });
    expect(writes().filter(request => request.path === '/v1/pages')).toHaveLength(0);
  });

  it('archives a page this entry left half written, and asks for a retry', async () => {
    responder = request => (request.method === 'POST' && request.path === `/v1/databases/${DATABASE}/query`)
      ? { status: 200, body: { results: [{ id: 'partial' }] } }
      : defaultResponder(request);
    const progress = vi.fn();
    const body = Array.from({ length: 150 }, (_, index) => `line ${index}`).join('\n');
    expect(await sinkFor().publish(entry({ body, notionPage: 'partial' }), progress)).toMatchObject({ kind: 'retry' });
    expect(writes().find(request => request.path === '/v1/pages/partial')?.body).toEqual({ archived: true });
    expect(writes().filter(request => request.path === '/v1/pages')).toHaveLength(0);
    expect(progress).toHaveBeenCalledWith({ notionPage: undefined });
  });

  it('leaves a row alone when this entry did not write it, even when its block count differs', async () => {
    responder = request => (request.method === 'POST' && request.path === `/v1/databases/${DATABASE}/query`)
      ? { status: 200, body: { results: [{ id: 'complete' }] } }
      : defaultResponder(request);
    const body = Array.from({ length: 150 }, (_, index) => `line ${index}`).join('\n');
    expect(await sinkFor().publish(entry({ body }))).toEqual({ kind: 'done' });
    expect(writes()).toHaveLength(0);
  });

  it('marks pending before the create call, records its page before the next block batch, and clears the record once every block is in', async () => {
    const progress = vi.fn();
    const body = Array.from({ length: 150 }, (_, index) => `line ${index}`).join('\n');
    expect(await sinkFor().publish(entry({ body }), progress)).toEqual({ kind: 'done' });
    expect(progress.mock.calls).toEqual([[{ notionPage: 'pending' }], [{ notionPage: 'page-1' }], [{ notionPage: undefined }]]);
  });

  it('marks nothing pending for a page that fits in one batch', async () => {
    const progress = vi.fn();
    const body = Array.from({ length: 100 }, (_, index) => `line ${index}`).join('\n');
    expect(await sinkFor().publish(entry({ body }), progress)).toEqual({ kind: 'done' });
    expect(progress).not.toHaveBeenCalled();
  });

  it('unmarks the pending record when Notion refuses the create call with a client error', async () => {
    responder = request => (request.method === 'POST' && request.path === '/v1/pages')
      ? { status: 400, body: { code: 'validation_error' } }
      : defaultResponder(request);
    const state: { notionPage?: string } = {};
    const progress = (patch: { notionPage?: string }) => Object.assign(state, patch);
    const body = Array.from({ length: 150 }, (_, index) => `line ${index}`).join('\n');

    expect(await sinkFor().publish(entry({ body }), progress)).toMatchObject({ kind: 'skip' });
    expect(state.notionPage).toBeUndefined();
  });

  it('unmarks the pending record when the switch holds the create call, and sends nothing', async () => {
    responder = request => {
      if (request.method === 'POST' && request.path === `/v1/databases/${DATABASE}/query`) {
        // The switch goes on after the lookup and before the create call.
        setSwitch();
        return { status: 200, body: { results: [] } };
      }
      return defaultResponder(request);
    };
    const state: { notionPage?: string } = {};
    const progress = (patch: { notionPage?: string }) => Object.assign(state, patch);
    const body = Array.from({ length: 150 }, (_, index) => `line ${index}`).join('\n');

    expect(await sinkFor().publish(entry({ body }), progress)).toMatchObject({ kind: 'hold' });
    expect(writes()).toHaveLength(0);
    expect(state.notionPage).toBeUndefined();
  });

  it('keeps the pending record when the create call fails on the server, since Notion may have made the page', async () => {
    responder = request => (request.method === 'POST' && request.path === '/v1/pages')
      ? { status: 500, body: { code: 'internal_server_error' } }
      : defaultResponder(request);
    const state: { notionPage?: string } = {};
    const progress = (patch: { notionPage?: string }) => Object.assign(state, patch);
    const body = Array.from({ length: 150 }, (_, index) => `line ${index}`).join('\n');

    expect(await sinkFor().publish(entry({ body }), progress)).toMatchObject({ kind: 'retry' });
    expect(state).toEqual({ notionPage: 'pending' });
  });

  it('leaves a row alone and writes nothing, whatever its children hold', async () => {
    responder = request => {
      if (request.method === 'POST' && request.path === `/v1/databases/${DATABASE}/query`) return { status: 200, body: { results: [{ id: 'whole' }] } };
      if (request.method === 'GET' && request.path === '/v1/blocks/whole/children?page_size=100') {
        return { status: 200, body: { results: Array.from({ length: 100 }, (_, index) => ({ id: `a${index}` })), has_more: true, next_cursor: 'cursor-2' } };
      }
      if (request.method === 'GET' && request.path === '/v1/blocks/whole/children?page_size=100&start_cursor=cursor-2') {
        return { status: 200, body: { results: Array.from({ length: 50 }, (_, index) => ({ id: `c${index}` })), has_more: false } };
      }
      return defaultResponder(request);
    };
    const body = Array.from({ length: 150 }, (_, index) => `line ${index}`).join('\n');
    expect(await sinkFor().publish(entry({ body }))).toEqual({ kind: 'done' });
    expect(writes()).toHaveLength(0);
  });

  it('reports a 429 as a retry that carries the Retry-After hint', async () => {
    responder = request => (request.method === 'POST' && request.path === `/v1/databases/${DATABASE}/query`)
      ? { status: 429, body: {}, headers: { 'retry-after': '0' } }
      : defaultResponder(request);
    expect(await sinkFor().publish(entry())).toEqual({ kind: 'retry', reason: expect.any(String), retryAfterMs: 0 });
    expect(writes().filter(request => request.path === '/v1/pages')).toHaveLength(0);
  });

  it('stops the sink on 401 and keeps the entry queued', async () => {
    responder = request => (request.method === 'GET' && request.path === `/v1/databases/${DATABASE}`)
      ? { status: 401, body: { code: 'unauthorized' } }
      : defaultResponder(request);
    const result = await sinkFor().publish(entry());
    expect(result).toMatchObject({ kind: 'stop' });
  });

  it('stops the sink on a 400 from the lookup and writes no page', async () => {
    responder = request => (request.method === 'POST' && request.path === `/v1/databases/${DATABASE}/query`)
      ? { status: 400, body: { code: 'validation_error' } }
      : defaultResponder(request);
    expect(await sinkFor().publish(entry())).toMatchObject({ kind: 'stop' });
    expect(writes().filter(request => request.path === '/v1/pages')).toHaveLength(0);
  });

  it('stops the sink when the database has no Export Key and the property cannot be added', async () => {
    responder = request => (request.method === 'GET' && request.path === `/v1/databases/${DATABASE}`)
      ? { status: 200, body: { properties: { ...FULL_SCHEMA, 'Export Key': undefined } } }
      : defaultResponder(request);
    expect(await sinkFor({ autoCreate: false }).publish(entry())).toMatchObject({ kind: 'stop' });
    expect(writes().filter(request => request.path === '/v1/pages')).toHaveLength(0);
  });

  it('writes 250 blocks in 3 requests: the page with 100, then 100 and 50', async () => {
    const body = Array.from({ length: 250 }, (_, index) => `line ${index}`).join('\n');
    expect(await sinkFor().publish(entry({ body }))).toEqual({ kind: 'done' });
    const contentWrites = writes().filter(request => request.path === '/v1/pages' || request.path.endsWith('/children'));
    expect(contentWrites).toHaveLength(3);
    const created = contentWrites[0].body as { children: unknown[] };
    expect(created.children).toHaveLength(NOTION_BLOCK_BATCH);
    expect((contentWrites[1].body as { children: unknown[] }).children).toHaveLength(NOTION_BLOCK_BATCH);
    expect((contentWrites[2].body as { children: unknown[] }).children).toHaveLength(50);
  });

  it('archives the page and asks for a retry when a block batch keeps failing', async () => {
    responder = request => (request.method === 'PATCH' && request.path.startsWith('/v1/blocks/'))
      ? { status: 500, body: {} }
      : defaultResponder(request);
    const body = Array.from({ length: 150 }, (_, index) => `line ${index}`).join('\n');
    expect(await sinkFor().publish(entry({ body }))).toMatchObject({ kind: 'retry' });
    const archived = writes().find(request => request.path === '/v1/pages/page-1');
    expect(archived?.body).toEqual({ archived: true });
  });

  it('archives a page whose create answer was lost, and creates it whole on the attempt after', async () => {
    // Notion stores the page, but the answer to its create call never arrives: the client gets a 504 and the page holds one batch of blocks.
    let lost = false;
    let archived = false;
    responder = request => {
      if (request.method === 'POST' && request.path === '/v1/pages' && !lost) {
        lost = true;
        return { status: 504, body: {} };
      }
      if (request.method === 'POST' && request.path === `/v1/databases/${DATABASE}/query`) {
        return { status: 200, body: { results: lost && !archived ? [{ id: 'page-1' }] : [] } };
      }
      if (request.method === 'PATCH' && request.path === '/v1/pages/page-1') {
        archived = true;
        return { status: 200, body: {} };
      }
      return defaultResponder(request);
    };
    // The progress record stands in for the queue file: each patch is merged into the entry the next attempt reads.
    const state: { notionPage?: string } = {};
    const progress = (patch: { notionPage?: string }) => Object.assign(state, patch);
    const body = Array.from({ length: 150 }, (_, index) => `line ${index}`).join('\n');

    expect(await sinkFor().publish(entry({ body }), progress)).toMatchObject({ kind: 'retry' });
    expect(state).toEqual({ notionPage: 'pending' });

    expect(await sinkFor().publish(entry({ body, notionPage: state.notionPage }), progress)).toMatchObject({ kind: 'retry' });
    expect(writes().find(request => request.path === '/v1/pages/page-1')?.body).toEqual({ archived: true });
    expect(state.notionPage).toBeUndefined();

    expect(await sinkFor().publish(entry({ body, notionPage: state.notionPage }), progress)).toEqual({ kind: 'done' });
    expect(writes().filter(request => request.path === '/v1/pages')).toHaveLength(2);
  });

  it('cuts a property over 200,000 characters to 200,000', async () => {
    expect(await sinkFor().publish(entry({ sources: ['x'.repeat(250_000)] }))).toEqual({ kind: 'done' });
    const page = writes().find(request => request.path === '/v1/pages')?.body as { properties: Record<string, { rich_text?: Array<{ text: { content: string } }> }> };
    const sources = page.properties.Sources.rich_text ?? [];
    const length = sources.reduce((total, part) => total + part.text.content.length, 0);
    expect(length).toBe(NOTION_MAX_PROPERTY_CHARS);
  });

  it('keeps the token out of the log and out of the result', async () => {
    responder = () => ({ status: 401, body: { code: 'unauthorized' } });
    const result = await sinkFor().publish(entry());
    expect(result).toMatchObject({ kind: 'stop', reason: expect.any(String) });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(vi.mocked(console.error).mock.calls.flat().join(' ')).not.toContain(TOKEN);
  });

  it('asks egressFor for the egress of each entry it sends', async () => {
    const egressFor = vi.fn((_entry: PublishEntry) => egress);
    const sink = sinkFor({ egressFor });
    expect(await sink.publish(entry({ cwd: '/work/one' }))).toEqual({ kind: 'done' });
    expect(await sink.publish(entry({ key: 'billing.md', cwd: '/work/two' }))).toEqual({ kind: 'done' });
    expect(egressFor.mock.calls.map(([sent]) => sent.cwd)).toEqual(['/work/one', '/work/two']);
  });

  it('sends every request with redirect set to error', async () => {
    expect(await sinkFor().publish(entry())).toEqual({ kind: 'done' });
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(0);
    for (const [, init] of fetchSpy.mock.calls) expect(init).toMatchObject({ redirect: 'error' });
  });

  it('holds the entry under the switch, loopback included, and sends no request', async () => {
    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:/);
    setSwitch();
    expect(await sinkFor().publish(entry())).toMatchObject({ kind: 'hold', reason: expect.any(String) });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it('sends the next entry once the switch is lifted after the first was held', async () => {
    const sink = sinkFor();
    setSwitch();
    expect(await sink.publish(entry())).toMatchObject({ kind: 'hold' });
    clearSwitch();
    expect(await sink.publish(entry({ key: 'billing.md' }))).toEqual({ kind: 'done' });
    expect(fetchSpy).toHaveBeenCalled();
    expect(writes().filter(request => request.path === '/v1/pages')).toHaveLength(1);
  });

  it('holds the entry when the switch goes on between two block batches, and keeps the page for the next attempt', async () => {
    let created = false;
    let archived = false;
    responder = request => {
      if (request.method === 'POST' && request.path === '/v1/pages' && !created) {
        // Notion creates the page; the switch goes on before the second batch is sent.
        created = true;
        setSwitch();
        return { status: 200, body: { id: 'page-1' } };
      }
      if (request.method === 'POST' && request.path === `/v1/databases/${DATABASE}/query`) {
        return { status: 200, body: { results: created && !archived ? [{ id: 'page-1' }] : [] } };
      }
      if (request.method === 'PATCH' && request.path === '/v1/pages/page-1') {
        archived = true;
        return { status: 200, body: {} };
      }
      return defaultResponder(request);
    };
    const state: { notionPage?: string } = {};
    const progress = (patch: { notionPage?: string }) => Object.assign(state, patch);
    const body = Array.from({ length: 150 }, (_, index) => `line ${index}`).join('\n');
    const sink = sinkFor();

    // The archive is refused by the switch too, so the page stays marked and nothing is sent after the create call.
    expect(await sink.publish(entry({ body }), progress)).toMatchObject({ kind: 'hold' });
    expect(writes().map(request => `${request.method} ${request.path}`)).toEqual(['POST /v1/pages']);
    expect(state).toEqual({ notionPage: 'page-1' });

    // The next attempt, with the switch lifted, archives the marked page and asks for a retry.
    clearSwitch();
    expect(await sink.publish(entry({ body, notionPage: state.notionPage }), progress)).toMatchObject({ kind: 'retry' });
    expect(writes().find(request => request.path === '/v1/pages/page-1')?.body).toEqual({ archived: true });
    expect(state.notionPage).toBeUndefined();

    expect(await sink.publish(entry({ body, notionPage: state.notionPage }), progress)).toEqual({ kind: 'done' });
    expect(writes().filter(request => request.path === '/v1/pages')).toHaveLength(2);
  });
});

describe('normalizeNotionDatabaseId', () => {
  it('reads the id from a database URL whose title comes before it', () => {
    expect(normalizeNotionDatabaseId(`https://www.notion.so/team/Team-Database-${DATABASE}?v=abc`)).toBe(DATABASE);
  });

  it('reads a dashed id and a bare id', () => {
    expect(normalizeNotionDatabaseId('01234567-89ab-cdef-0123-456789abcdef')).toBe(DATABASE);
    expect(normalizeNotionDatabaseId(DATABASE)).toBe(DATABASE);
  });
});
