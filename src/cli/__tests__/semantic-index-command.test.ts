import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runIndexBuild, runIndexClear, runIndexStatus } from '../semantic-index.js';
import { semanticIndexDbPath, writeAutoBuildError } from '../../features/semantic-index/store.js';
import { startFakeEmbeddingServer, type FakeEmbeddingServer } from '../../features/semantic-index/__tests__/fake-embedding-server.js';

let root = '';
let stateDir = '';
let savedStateDir: string | undefined;
let server: FakeEmbeddingServer;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'omc-semantic-cli-'));
  stateDir = mkdtempSync(join(tmpdir(), 'omc-semantic-cli-state-'));
  // A project outside git keeps its state in the home directory unless OMC_STATE_DIR is set, so the tests pin it.
  savedStateDir = process.env.OMC_STATE_DIR;
  process.env.OMC_STATE_DIR = stateDir;
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'auth.ts'), 'export function login(user: string) {\n  return user;\n}\n');
  server = await startFakeEmbeddingServer(64);
});

afterEach(async () => {
  await server.close();
  if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = savedStateDir;
  rmSync(root, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

const ON = { OMC_SEMANTIC_INDEX: '1', OMC_SEMANTIC_MODEL: 'fake-embed' };

describe('omc index build', () => {
  it('refuses to build while OMC_SEMANTIC_INDEX is not 1, and writes no index', async () => {
    const result = await runIndexBuild(root, { OMC_SEMANTIC_MODEL: 'fake-embed', OMC_SEMANTIC_BASE_URL: server.url });

    expect(result.exitCode).toBe(1);
    expect(result.stderr.join('\n')).toContain('OMC_SEMANTIC_INDEX=1');
    expect(existsSync(semanticIndexDbPath(root))).toBe(false);
  });

  it('builds the index and reports the counts', async () => {
    const result = await runIndexBuild(root, { ...ON, OMC_SEMANTIC_BASE_URL: server.url });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.join('\n')).toMatch(/Indexed 1 files?, \d+ chunks/);
  });

  it('refuses to start while another build holds the lock, and writes no index', async () => {
    mkdirSync(dirname(semanticIndexDbPath(root)), { recursive: true });
    writeFileSync(join(dirname(semanticIndexDbPath(root)), 'build.lock'), String(process.pid));

    const result = await runIndexBuild(root, { ...ON, OMC_SEMANTIC_BASE_URL: server.url });

    expect(result.exitCode).toBe(1);
    expect(result.stderr.join('\n')).toContain('another build is running');
    expect(existsSync(semanticIndexDbPath(root))).toBe(false);
  });

  it('reports a configuration error with exit code 1', async () => {
    const result = await runIndexBuild(root, { OMC_SEMANTIC_INDEX: '1' });

    expect(result.exitCode).toBe(1);
    expect(result.stderr.join('\n')).toContain('OMC_SEMANTIC_MODEL is required');
  });
});

describe('omc index status', () => {
  it('reports that nothing is indexed before a build', () => {
    const result = runIndexStatus(root, false);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.join('\n')).toContain('indexed: no');
  });

  it('shows why the last automatic build failed', () => {
    writeAutoBuildError(semanticIndexDbPath(root), new Error('provider down'));
    const result = runIndexStatus(root, false);

    expect(result.stdout.join('\n')).toContain('last automatic build failed');
    expect(result.stdout.join('\n')).toContain('provider down');
  });

  it('shows a build that is running', () => {
    mkdirSync(dirname(semanticIndexDbPath(root)), { recursive: true });
    writeFileSync(join(dirname(semanticIndexDbPath(root)), 'build.lock'), String(process.pid));

    expect(runIndexStatus(root, false).stdout.join('\n')).toContain('build: running');
    expect(runIndexStatus(root, true).stdout.join('\n')).toContain('"building": true');
  });

  it('clears the record of a failed automatic build after a good manual build', async () => {
    writeAutoBuildError(semanticIndexDbPath(root), new Error('provider down'));
    await runIndexBuild(root, { ...ON, OMC_SEMANTIC_BASE_URL: server.url });

    expect(runIndexStatus(root, false).stdout.join('\n')).not.toContain('last automatic build failed');
  });

  it('prints the status as JSON on request', async () => {
    await runIndexBuild(root, { ...ON, OMC_SEMANTIC_BASE_URL: server.url });
    const result = runIndexStatus(root, true);
    const status = JSON.parse(result.stdout.join('\n')) as Record<string, unknown>;

    expect(status).toMatchObject({ indexed: true, files: 1, model: 'fake-embed', dim: 64 });
  });
});

describe('omc index clear', () => {
  it('removes the index so that status reports nothing indexed', async () => {
    await runIndexBuild(root, { ...ON, OMC_SEMANTIC_BASE_URL: server.url });
    const cleared = runIndexClear(root);

    expect(cleared.exitCode).toBe(0);
    expect(existsSync(semanticIndexDbPath(root))).toBe(false);
    expect(runIndexStatus(root, false).stdout.join('\n')).toContain('indexed: no');
  });
});

describe('the CLI program', () => {
  it('registers the index command', async () => {
    process.env.OMC_CLI_SKIP_PARSE = '1';
    const { buildProgram } = await import('../index.js');

    expect(buildProgram().commands.map((command) => command.name())).toContain('index');
  });
});
