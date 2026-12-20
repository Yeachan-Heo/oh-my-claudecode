import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildIndex } from '../indexer.js';
import { searchSemantic, SEARCH_SNIPPET_CHARS } from '../search.js';
import { openStore, replaceFile, semanticIndexDbPath } from '../store.js';
import { hashEmbed, startFakeEmbeddingServer, type FakeEmbeddingServer } from './fake-embedding-server.js';

const chunkReads = vi.hoisted(() => [] as Array<string | null>);

vi.mock('../store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store.js')>();
  return {
    ...actual,
    chunkText: (...args: Parameters<typeof actual.chunkText>) => {
      const text = actual.chunkText(...args);
      chunkReads.push(text);
      return text;
    },
  };
});

const DIM = 64;
const ENABLED = { OMC_SEMANTIC_INDEX: '1', OMC_SEMANTIC_MODEL: 'fake-embed' };
const AUTH = [
  '// The user login checks a password and returns a token for the user session.',
  'export function login(user: string, password: string): string {',
  '  return check(user, password) ? `user token ${user}` : "";',
  '}',
  '',
].join('\n');
const DB = [
  'export function connect(url: string): string {',
  '  return `database pool opened for ${url}`;',
  '}',
  '',
].join('\n');

let root: string;
let stateDir: string;
let dbPath: string;
let server: FakeEmbeddingServer;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'omc-semantic-search-'));
  stateDir = mkdtempSync(join(tmpdir(), 'omc-semantic-search-state-'));
  dbPath = join(stateDir, 'index.db');
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'auth.ts'), AUTH);
  writeFileSync(join(root, 'src', 'db.ts'), DB);
  server = await startFakeEmbeddingServer(DIM);
  await buildIndex({
    root,
    dbPath,
    config: { provider: 'ollama', baseUrl: server.url, model: 'fake-embed', apiKey: undefined },
    embed: { retryBaseMs: 1 },
  });
});

afterEach(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

function search(query: string, options: { limit?: number; path?: string; env?: NodeJS.ProcessEnv } = {}) {
  return searchSemantic(query, {
    root,
    dbPath,
    env: { ...ENABLED, OMC_SEMANTIC_BASE_URL: server.url, ...options.env },
    limit: options.limit,
    path: options.path,
  });
}

describe('searchSemantic', () => {
  it('reports disabled without OMC_SEMANTIC_INDEX=1 and does not call the provider', async () => {
    const before = server.requests.length;
    const result = await searchSemantic('user login token', { root, dbPath, env: { OMC_SEMANTIC_BASE_URL: server.url } });

    expect(result).toEqual({ state: 'disabled' });
    expect(server.requests.length).toBe(before);
  });

  it('reports empty when nothing has been indexed', async () => {
    const result = await searchSemantic('user login token', {
      root,
      dbPath: join(stateDir, 'other.db'),
      env: { ...ENABLED, OMC_SEMANTIC_BASE_URL: server.url },
    });

    expect(result).toEqual({ state: 'empty', autoBuildError: null });
  });

  it('ranks the chunk with the query words first, with its line range', async () => {
    const result = await search('user login token');

    expect(result.state).toBe('ok');
    if (result.state !== 'ok') return;
    expect(result.hits[0]).toMatchObject({ path: 'src/auth.ts', startLine: 1, endLine: 4 });
    expect(result.hits[0].score).toBeGreaterThan(result.hits[1]?.score ?? -Infinity);
  });

  it('returns at most limit hits, 10 by default', async () => {
    const result = await search('user login token', { limit: 1 });

    expect(result.state === 'ok' && result.hits).toHaveLength(1);
  });

  it('keeps only the files under the path prefix', async () => {
    const result = await search('database pool', { path: 'src/auth' });

    expect(result.state === 'ok' && result.hits.length).toBe(1);
    expect(result.state === 'ok' && result.hits[0].path).toBe('src/auth.ts');
  });

  it('cuts the snippet to 800 characters', async () => {
    const long = `${AUTH}\n${'user token '.repeat(200)}\n`;
    writeFileSync(join(root, 'src', 'auth.ts'), long);
    await buildIndex({
      root,
      dbPath,
      config: { provider: 'ollama', baseUrl: server.url, model: 'fake-embed', apiKey: undefined },
      embed: { retryBaseMs: 1 },
    });
    const result = await search('user token');

    expect(SEARCH_SNIPPET_CHARS).toBe(800);
    expect(result.state === 'ok' && result.hits.every((hit) => hit.snippet.length <= SEARCH_SNIPPET_CHARS)).toBe(true);
  });

  it('throws, without a result, when the provider is unreachable', async () => {
    const closed = await startFakeEmbeddingServer(DIM);
    const url = closed.url;
    await closed.close();

    await expect(search('user login token', { env: { OMC_SEMANTIC_BASE_URL: url } })).rejects.toThrow(
      `embedding provider unreachable: ${url}`,
    );
  });
});

describe('a build that commits while the query is being embedded', () => {
  it('drops the hits of the replaced chunks instead of throwing', async () => {
    server.delayMs = 300;
    chunkReads.length = 0;
    const sent = server.requests.length;
    const pending = search('user login token');
    while (server.requests.length === sent) await new Promise((resolve) => setTimeout(resolve, 10));
    const db = openStore(dbPath);
    try {
      replaceFile(db, {
        path: 'src/auth.ts',
        sha256: 'replaced',
        mtimeMs: 1,
        chunks: [{ startLine: 1, endLine: 1, text: 'export const replaced = 1;', vector: hashEmbed('replaced', DIM) }],
      });
    } finally {
      db.close();
    }

    const result = await pending;

    expect(chunkReads).toContain(null);
    expect(result.state).toBe('ok');
    if (result.state !== 'ok') return;
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.every((hit) => hit.path === 'src/db.ts')).toBe(true);
  });

  it('drops a hit whose chunk id a build reused for other text', async () => {
    server.delayMs = 300;
    const sent = server.requests.length;
    const pending = search('database pool');
    while (server.requests.length === sent) await new Promise((resolve) => setTimeout(resolve, 10));
    const db = openStore(dbPath);
    try {
      // src/db.ts holds the highest chunk ids, so the new chunk takes the id its old chunk had.
      replaceFile(db, {
        path: 'src/db.ts',
        sha256: 'replaced',
        mtimeMs: 1,
        chunks: [{ startLine: 1, endLine: 1, text: 'export const replaced = 1;', vector: hashEmbed('replaced', DIM) }],
      });
    } finally {
      db.close();
    }

    const result = await pending;

    expect(result.state).toBe('ok');
    if (result.state !== 'ok') return;
    expect(result.hits.some((hit) => hit.path === 'src/db.ts')).toBe(false);
    expect(result.hits.some((hit) => hit.snippet === 'export const replaced = 1;')).toBe(false);
    expect(result.hits.length).toBeGreaterThan(0);
  });
});

describe('semanticIndexDbPath', () => {
  it('puts the index under the OMC state directory of the project', () => {
    const path = semanticIndexDbPath(root);

    expect(path).toContain(join('state', 'semantic-index'));
    expect(path.endsWith('index.db')).toBe(true);
  });
});
