/**
 * The semantic_search tool: its registration behind OMC_SEMANTIC_INDEX=1 and the OMC_DISABLE_TOOLS group, its answer
 * (ranked hits with line ranges, snippets of at most 800 characters, framed as untrusted data), and its errors, which
 * come back as isError results rather than exceptions.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAllTools, buildListToolsResponse } from '../../mcp/tool-registry.js';
import { semanticSearchTool } from '../semantic-tools.js';
import { buildIndex } from '../../features/semantic-index/indexer.js';
import { semanticIndexDbPath, writeAutoBuildError } from '../../features/semantic-index/store.js';
import { startFakeEmbeddingServer, type FakeEmbeddingServer } from '../../features/semantic-index/__tests__/fake-embedding-server.js';

let projectRoot = '';

vi.mock('../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../lib/worktree-paths.js')>('../../lib/worktree-paths.js');
  return { ...actual, validateWorkingDirectory: vi.fn(() => projectRoot) };
});

const AUTH = [
  '// The user login checks a password and returns a token for the user session.',
  'export function login(user: string, password: string): string {',
  '  return check(user, password) ? `user token ${user}` : "";',
  '}',
  '',
].join('\n');
const DB = 'export function connect(url: string): string {\n  return `database pool opened for ${url}`;\n}\n';

let dir = '';
let savedStateDir: string | undefined;
let server: FakeEmbeddingServer;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'omc-semantic-tool-'));
  // A project outside git keeps its state in the home directory unless OMC_STATE_DIR is set, so the tests pin it.
  savedStateDir = process.env.OMC_STATE_DIR;
  process.env.OMC_STATE_DIR = join(dir, 'omc-state');
  projectRoot = join(dir, 'project');
  mkdirSync(join(projectRoot, 'src'), { recursive: true });
  writeFileSync(join(projectRoot, 'src', 'auth.ts'), AUTH);
  writeFileSync(join(projectRoot, 'src', 'db.ts'), DB);
  server = await startFakeEmbeddingServer(64);
  process.env.OMC_SEMANTIC_INDEX = '1';
  process.env.OMC_SEMANTIC_MODEL = 'fake-embed';
  process.env.OMC_SEMANTIC_BASE_URL = server.url;
});

afterEach(async () => {
  await server.close();
  for (const name of ['OMC_SEMANTIC_INDEX', 'OMC_SEMANTIC_MODEL', 'OMC_SEMANTIC_BASE_URL']) delete process.env[name];
  if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = savedStateDir;
  rmSync(dir, { recursive: true, force: true });
});

async function buildProjectIndex(): Promise<void> {
  await buildIndex({
    root: projectRoot,
    dbPath: semanticIndexDbPath(projectRoot),
    config: { provider: 'ollama', baseUrl: server.url, model: 'fake-embed', apiKey: undefined },
    embed: { retryBaseMs: 1 },
  });
}

function run(args: Record<string, unknown>) {
  return semanticSearchTool.handler(args) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
}

describe('semantic_search registration', () => {
  it('is listed only when OMC_SEMANTIC_INDEX=1 is set when the server starts', () => {
    const names = (env: Record<string, string>) =>
      buildListToolsResponse(undefined, buildAllTools(env)).tools.map((tool) => tool.name);

    expect(names({})).not.toContain('semantic_search');
    expect(names({ OMC_SEMANTIC_INDEX: '1' })).toContain('semantic_search');
  });

  it('is hidden by OMC_DISABLE_TOOLS=semantic', () => {
    const names = buildListToolsResponse('semantic', buildAllTools({ OMC_SEMANTIC_INDEX: '1' })).tools.map((tool) => tool.name);

    expect(names).not.toContain('semantic_search');
  });

  it('is a read-only tool', () => {
    expect(semanticSearchTool.annotations).toEqual({ readOnlyHint: true });
    expect(semanticSearchTool.name).toBe('semantic_search');
  });
});

describe('semantic_search answer', () => {
  it('returns the best chunk first with its path and line range, framed as untrusted data', async () => {
    await buildProjectIndex();
    const result = await run({ query: 'user login token' });

    expect(result.isError).toBeUndefined();
    const text = result.content[0].text;
    expect(text).toMatch(/src\/auth\.ts:1-4/);
    expect(text.indexOf('src/db.ts')).toBeGreaterThan(text.indexOf('src/auth.ts'));
    expect(text).toContain('UNTRUSTED');
  });

  it('caps each snippet at 800 characters', async () => {
    // One line of 991 characters is one chunk of 991 characters: the snippet must stop at 72 full repeats (792) plus 8.
    writeFileSync(join(projectRoot, 'src', 'auth.ts'), `${'user token '.repeat(90)}\n`);
    await buildProjectIndex();
    const result = await run({ query: 'user token' });

    expect(result.content[0].text).toContain('user token '.repeat(72));
    expect(result.content[0].text).not.toContain('user token '.repeat(73));
  });

  it('says why the last automatic build failed when the index is empty', async () => {
    writeAutoBuildError(semanticIndexDbPath(projectRoot), new Error('OMC_SEMANTIC_MODEL is required'));
    const result = await run({ query: 'user login token' });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('omc index build');
    expect(result.content[0].text).toContain('OMC_SEMANTIC_MODEL is required');
  });

  it('says so when nothing is indexed, and is not an error', async () => {
    const result = await run({ query: 'user login token' });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('omc index build');
  });

  it('returns isError with the provider URL when the provider cannot be reached', async () => {
    await buildProjectIndex();
    const url = server.url;
    await server.close();
    process.env.OMC_SEMANTIC_BASE_URL = url;

    const result = await run({ query: 'user login token' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(`embedding provider unreachable: ${url}`);
    server = await startFakeEmbeddingServer(64);
  });

  it('answers isError within the query budget when the provider accepts the request and never answers', async () => {
    await buildProjectIndex();
    server.delayMs = 15_000;
    const started = Date.now();
    const result = await run({ query: 'user login token' });

    expect(result.isError).toBe(true);
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);

  it('rejects an empty query and an out-of-range limit before it searches', async () => {
    expect((await run({ query: '' })).isError).toBe(true);
    const tooMany = await run({ query: 'user', limit: 500 });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.content[0].text).toContain('limit');
  });
});
