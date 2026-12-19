import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildIndex, clearIndex, indexStatus } from '../indexer.js';
import { indexedPaths, readIndexedChunks } from '../store.js';
import { chunkSource, CHUNK_MAX_CHARS, CHUNK_MIN_CHARS } from '../chunker.js';
import type { SemanticConfig } from '../config.js';
import { startFakeEmbeddingServer, type FakeEmbeddingServer } from './fake-embedding-server.js';

const DIM = 64;
const AUTH = [
  '// The user login checks a password and returns a token for the user session.',
  'export function login(user: string, password: string): string {',
  '  const check = user.length > 0 && password.length > 7;',
  '  return check ? `user token ${user}` : "";',
  '}',
  '',
  'export function verifyToken(token: string): boolean {',
  '  return token.startsWith("user token");',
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
  root = mkdtempSync(join(tmpdir(), 'omc-semantic-indexer-'));
  stateDir = mkdtempSync(join(tmpdir(), 'omc-semantic-state-'));
  dbPath = join(stateDir, 'index.db');
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'node_modules'));
  writeFileSync(join(root, 'src', 'auth.ts'), AUTH);
  writeFileSync(join(root, 'src', 'db.ts'), DB);
  writeFileSync(join(root, '.env'), 'SECRET=1\n');
  writeFileSync(join(root, 'node_modules', 'x.js'), 'module.exports = 1;\n');
  server = await startFakeEmbeddingServer(DIM);
});

afterEach(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

function config(overrides: Partial<SemanticConfig> = {}): SemanticConfig {
  return { provider: 'ollama', baseUrl: server.url, model: 'fake-embed', apiKey: undefined, ...overrides };
}

const FAST = { retryBaseMs: 1 };

function build(overrides: Partial<SemanticConfig> = {}) {
  return buildIndex({ root, dbPath, config: config(overrides), embed: FAST });
}

describe('buildIndex', () => {
  it('indexes the code files and leaves out .env and node_modules', async () => {
    await build();

    expect(indexedPaths(dbPath)).toEqual(['src/auth.ts', 'src/db.ts']);
  });

  it('keeps every chunk between 100 and 1000 characters, except the last chunk of a file', async () => {
    await build();

    for (const path of ['src/auth.ts', 'src/db.ts']) {
      const chunks = readIndexedChunks(dbPath).filter((chunk) => chunk.path === path);
      chunks.slice(0, -1).forEach((chunk) => {
        expect(chunk.text.length).toBeGreaterThanOrEqual(CHUNK_MIN_CHARS);
        expect(chunk.text.length).toBeLessThanOrEqual(CHUNK_MAX_CHARS);
      });
      expect(chunks.length).toBeGreaterThan(0);
    }
  });

  it('stores the chunks the chunker produces, with their line ranges', async () => {
    await build();
    const expected = (await chunkSource('src/auth.ts', AUTH)).map(({ startLine, endLine, text }) => ({ startLine, endLine, text }));
    const stored = readIndexedChunks(dbPath)
      .filter((chunk) => chunk.path === 'src/auth.ts')
      .map(({ startLine, endLine, text }) => ({ startLine, endLine, text }));

    expect(stored).toEqual(expected);
    expect(stored[0].startLine).toBe(1);
  });

  it('leaves out files that .omcignore names', async () => {
    writeFileSync(join(root, '.omcignore'), 'db.ts\n');
    await build();

    expect(indexedPaths(dbPath)).toEqual(['.omcignore', 'src/auth.ts']);
  });

  it('sends no secret to the provider', async () => {
    writeFileSync(join(root, 'src', 'auth.ts'), `${AUTH}const key = "sk-ant-api03-AAAAAAAAAAAAAAAAAAAA";\n`);
    await build();

    const sent = JSON.stringify(server.requests);
    expect(sent).not.toContain('AAAAAAAAAAAAAAAAAAAA');
    expect(sent).toContain('[REDACTED]');
    expect(readIndexedChunks(dbPath).some((chunk) => chunk.text.includes('AAAAAAAAAAAAAAAAAAAA'))).toBe(false);
  });

  it('embeds only the chunks of the file that changed since the last build', async () => {
    await build();
    server.requests.length = 0;
    const changed = `${AUTH}// a new line\n`;
    writeFileSync(join(root, 'src', 'auth.ts'), changed);

    const result = await build();
    const sentInputs = server.requests.flatMap((request) => request.body.input);
    const expected = (await chunkSource('src/auth.ts', changed)).map((chunk) => chunk.text);

    expect(sentInputs).toEqual(expected);
    expect(result.embedded).toBe(expected.length);
  });

  it('removes the rows of a file that was deleted', async () => {
    await build();
    rmSync(join(root, 'src', 'auth.ts'));
    const result = await build();

    expect(indexedPaths(dbPath)).toEqual(['src/db.ts']);
    expect(result.removed).toBe(1);
  });

  it('refuses a model change and tells the user to run omc index clear', async () => {
    await build();

    await expect(build({ model: 'other-model' })).rejects.toThrow('omc index clear');
  });

  it('refuses a change of vector size and tells the user to run omc index clear', async () => {
    await build();
    const smaller = await startFakeEmbeddingServer(32);
    try {
      writeFileSync(join(root, 'src', 'db.ts'), `${DB}// changed\n`);
      await expect(
        buildIndex({ root, dbPath, config: config({ baseUrl: smaller.url }), embed: FAST }),
      ).rejects.toThrow('omc index clear');
    } finally {
      await smaller.close();
    }
  });

  it('reports the files, the chunks, the model, the vector size and the time of the last run', async () => {
    await build();
    const status = indexStatus(dbPath);

    expect(status).toMatchObject({ indexed: true, files: 2, model: 'fake-embed', dim: DIM });
    expect(status.chunks).toBeGreaterThanOrEqual(2);
    expect(Number.isNaN(Date.parse(status.lastRunAt ?? ''))).toBe(false);
  });

  it('reports an empty status before any build, and again after clear', async () => {
    expect(indexStatus(dbPath)).toEqual({ indexed: false, files: 0, chunks: 0, model: null, dim: null, lastRunAt: null });
    await build();
    clearIndex(dbPath);

    expect(indexStatus(dbPath).indexed).toBe(false);
    expect(indexedPaths(dbPath)).toEqual([]);
  });
});
