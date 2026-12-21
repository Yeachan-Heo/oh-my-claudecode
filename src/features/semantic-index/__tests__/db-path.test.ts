import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildIndex } from '../indexer.js';
import { indexedPaths, semanticIndexDbPath } from '../store.js';
import { startFakeEmbeddingServer, type FakeEmbeddingServer } from './fake-embedding-server.js';

const omc = vi.hoisted(() => ({ rootOf: (dir: string): string => dir }));

vi.mock('../../../lib/worktree-paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/worktree-paths.js')>()),
  getOmcRoot: (dir: string) => omc.rootOf(dir),
}));

let base: string;
let shared: string;
let server: FakeEmbeddingServer;

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'omc-semantic-dbpath-'));
  shared = join(base, 'shared-omc');
  server = await startFakeEmbeddingServer(64);
});

afterEach(async () => {
  await server.close();
  rmSync(base, { recursive: true, force: true });
});

describe('semanticIndexDbPath', () => {
  it('keeps <root>/.omc/state/semantic-index/index.db for a root that owns its state directory', () => {
    omc.rootOf = (dir) => join(dir, '.omc');
    const root = join(base, 'app');

    expect(semanticIndexDbPath(root)).toBe(join(root, '.omc', 'state', 'semantic-index', 'index.db'));
  });

  it('gives each root its own file when several roots resolve to one state directory', () => {
    omc.rootOf = () => shared;
    const app = join(base, 'app');
    const empty = join(base, 'empty');

    const appPath = semanticIndexDbPath(app);
    const emptyPath = semanticIndexDbPath(empty);

    expect(appPath).not.toBe(emptyPath);
    expect(appPath.startsWith(join(shared, 'state', 'semantic-index'))).toBe(true);
    expect(emptyPath.startsWith(join(shared, 'state', 'semantic-index'))).toBe(true);
    expect(semanticIndexDbPath(app)).toBe(appPath);
  });

  it('keeps a submodule apart from the superproject whose state directory it resolves to', () => {
    const parent = join(base, 'proj');
    const submodule = join(parent, 'vendor', 'lib');
    omc.rootOf = () => join(parent, '.omc');

    expect(semanticIndexDbPath(parent)).toBe(join(parent, '.omc', 'state', 'semantic-index', 'index.db'));
    expect(semanticIndexDbPath(submodule)).not.toBe(semanticIndexDbPath(parent));
  });

  it('gives a root reached through a symbolic link the file of its real path', () => {
    const real = join(base, 'data', 'app');
    const link = join(base, 'work', 'app');
    mkdirSync(real, { recursive: true });
    mkdirSync(join(base, 'work'));
    symlinkSync(real, link);
    omc.rootOf = (dir) => join(realpathSync(dir), '.omc');

    expect(semanticIndexDbPath(link)).toBe(semanticIndexDbPath(real));
  });

  it('does not let a build of an empty root delete the rows of another root that shares the state directory', async () => {
    omc.rootOf = () => shared;
    const app = join(base, 'app');
    const empty = join(base, 'empty');
    mkdirSync(join(app, 'src'), { recursive: true });
    mkdirSync(empty);
    writeFileSync(join(app, 'src', 'app.ts'), 'export function parentOnly() {\n  return 1;\n}\n');
    const config = { provider: 'ollama' as const, baseUrl: server.url, model: 'nomic-embed-text', apiKey: undefined };

    await buildIndex({ root: app, dbPath: semanticIndexDbPath(app), config, embed: { retryBaseMs: 1 } });
    await buildIndex({ root: empty, dbPath: semanticIndexDbPath(empty), config, embed: { retryBaseMs: 1 } });

    expect(indexedPaths(semanticIndexDbPath(app))).toEqual(['src/app.ts']);
    expect(indexedPaths(semanticIndexDbPath(empty))).toEqual([]);
  });
});
