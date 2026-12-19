import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runBackgroundBuild } from '../background.js';
import { semanticIndexDbPath } from '../store.js';
import { startFakeEmbeddingServer, type FakeEmbeddingServer } from './fake-embedding-server.js';

let projectRoot = '';

vi.mock('../../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/worktree-paths.js')>('../../../lib/worktree-paths.js');
  return { ...actual, validateWorkingDirectory: vi.fn(() => projectRoot) };
});

let dir = '';
let savedStateDir: string | undefined;
let server: FakeEmbeddingServer;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'omc-semantic-background-'));
  // A project outside git keeps its state in the home directory unless OMC_STATE_DIR is set, so the tests pin it.
  savedStateDir = process.env.OMC_STATE_DIR;
  process.env.OMC_STATE_DIR = join(dir, 'omc-state');
  projectRoot = join(dir, 'project');
  mkdirSync(join(projectRoot, 'src'), { recursive: true });
  writeFileSync(join(projectRoot, 'src', 'auth.ts'), 'export function login(user: string) {\n  return user;\n}\n');
  server = await startFakeEmbeddingServer(64);
});

afterEach(async () => {
  await server.close();
  if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = savedStateDir;
  rmSync(dir, { recursive: true, force: true });
});

describe('runBackgroundBuild', () => {
  it('does nothing and creates no index while OMC_SEMANTIC_INDEX is not 1', async () => {
    const result = await runBackgroundBuild(projectRoot, { OMC_SEMANTIC_MODEL: 'fake-embed', OMC_SEMANTIC_BASE_URL: server.url });

    expect(result).toBeNull();
    expect(existsSync(semanticIndexDbPath(projectRoot))).toBe(false);
    expect(server.requests).toHaveLength(0);
  });

  it('builds the index of the project root when the switch is on', async () => {
    const result = await runBackgroundBuild(projectRoot, {
      OMC_SEMANTIC_INDEX: '1',
      OMC_SEMANTIC_MODEL: 'fake-embed',
      OMC_SEMANTIC_BASE_URL: server.url,
    });

    expect(result).toMatchObject({ files: 1, removed: 0 });
    expect(existsSync(semanticIndexDbPath(projectRoot))).toBe(true);
  });
});
