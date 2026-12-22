import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runIndexClear, runIndexStatus } from '../../../cli/semantic-index.js';
import type { SemanticConfig } from '../config.js';
import { embedTexts } from '../embedder.js';
import { buildIndex } from '../indexer.js';
import { pathPrefix } from '../search.js';
import { indexedPaths, semanticIndexDbPath } from '../store.js';
import { startFakeEmbeddingServer } from './fake-embedding-server.js';

let dir = '';
let savedStateDir: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-semantic-hardening-'));
  savedStateDir = process.env.OMC_STATE_DIR;
  process.env.OMC_STATE_DIR = join(dir, 'omc-state');
});

afterEach(() => {
  if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = savedStateDir;
  rmSync(dir, { recursive: true, force: true });
});

describe('buildIndex', () => {
  it('drops a file that an ignore rule now excludes before it embeds the changed files', async () => {
    const server = await startFakeEmbeddingServer(64);
    try {
      const root = join(dir, 'project');
      const dbPath = join(dir, 'index.db');
      const config: SemanticConfig = { provider: 'ollama', baseUrl: server.url, model: 'fake-embed', apiKey: undefined };
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
      writeFileSync(join(root, 'private.ts'), 'export const secret = 2;\n');
      await buildIndex({ root, dbPath, config });

      writeFileSync(join(root, '.omcignore'), 'private.ts\n');
      writeFileSync(join(root, 'a.ts'), 'export const a = 3;\n');
      const broken: SemanticConfig = { ...config, baseUrl: 'http://127.0.0.1:1' };
      await expect(
        buildIndex({ root, dbPath, config: broken, embed: { retries: 0, retryBaseMs: 1, timeoutMs: 2000 } }),
      ).rejects.toThrow('unreachable');

      expect(indexedPaths(dbPath)).toEqual(['a.ts']);
    } finally {
      await server.close();
    }
  });
});

describe('embedTexts', () => {
  it('refuses a successful answer larger than the size its batch allows', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(`{"embeddings":[[${'1,'.repeat(300_000)}1]]}`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    const config: SemanticConfig = {
      provider: 'ollama',
      baseUrl: `http://127.0.0.1:${port}`,
      model: 'fake-embed',
      apiKey: undefined,
    };
    try {
      await expect(embedTexts(config, ['one input'], { retries: 0, retryBaseMs: 1 })).rejects.toThrow('over');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('pathPrefix', () => {
  it('reads backslashes as separators, makes an absolute path relative to the root, and treats . as no filter', () => {
    expect(pathPrefix('src\\auth', '/project')).toBe('src/auth');
    expect(pathPrefix('./src/auth', '/project')).toBe('src/auth');
    expect(pathPrefix('/project/src/auth', '/project')).toBe('src/auth');
    expect(pathPrefix('.', '/project')).toBeUndefined();
    expect(pathPrefix(undefined, '/project')).toBeUndefined();
  });
});

describe('omc index clear and status', () => {
  it('does not delete the index while a live build holds the lock', () => {
    const dbPath = semanticIndexDbPath(dir);
    mkdirSync(dirname(dbPath), { recursive: true });
    writeFileSync(dbPath, 'index');
    writeFileSync(join(dirname(dbPath), 'build.lock'), String(process.pid));

    const result = runIndexClear(dir);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.join('\n')).toContain('another build is running');
    expect(existsSync(dbPath)).toBe(true);
  });

  it('reports an index file that cannot be read as an error with the advice to clear it', () => {
    const dbPath = semanticIndexDbPath(dir);
    mkdirSync(dirname(dbPath), { recursive: true });
    writeFileSync(dbPath, 'this is not a database'.repeat(100));

    const result = runIndexStatus(dir, false);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.join('\n')).toContain('omc index clear');
  });
});
