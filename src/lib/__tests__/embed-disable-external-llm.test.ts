import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { SemanticConfig } from '../../features/semantic-index/config.js';
import { startFakeEmbeddingServer, type FakeEmbeddingServer } from '../../features/semantic-index/__tests__/fake-embedding-server.js';
import { embedTexts } from '../../features/semantic-index/embedder.js';
import { ingestKnowledge } from '../../hooks/wiki/ingest.js';
import { judgeMemoryWrite } from '../memory-guard/guard.js';
import { readEmbedConfig } from '../embed-client.js';
import { isExternalLLMDisabled } from '../security-config.js';
import { clearWorktreeCache } from '../worktree-paths.js';

vi.mock('../security-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../security-config.js')>()),
  isExternalLLMDisabled: vi.fn(() => false),
}));

const REMOTE_ENV = { OMC_EMBED_URL: 'https://embeddings.example.test/v1', OMC_EMBED_MODEL: 'text-embedding-3-small' };
const LOOPBACK_ENV = { OMC_EMBED_URL: 'http://127.0.0.1:11434/v1', OMC_EMBED_MODEL: 'nomic-embed-text' };
const REMOTE: SemanticConfig = { provider: 'openai-compatible', baseUrl: 'https://embeddings.example.test', model: 'm', apiKey: undefined };
const FAST = { retries: 0, retryBaseMs: 1 };

let server: FakeEmbeddingServer | undefined;

beforeEach(() => {
  vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
  await server?.close();
  server = undefined;
});

describe('disableExternalLLM and the embedding endpoint', () => {
  it('leaves memory without a vector config when the endpoint is remote', () => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(true);

    expect(readEmbedConfig(REMOTE_ENV)).toBeNull();
  });

  it('reads the switch of the project directory it is given, not only the working directory', () => {
    const project = '/work/repo';
    vi.mocked(isExternalLLMDisabled).mockImplementation(dir => dir === project);

    expect(readEmbedConfig(REMOTE_ENV, project)).toBeNull();
    expect(readEmbedConfig(REMOTE_ENV, '/work/other')?.baseUrl).toBe('https://embeddings.example.test/v1');
    expect(isExternalLLMDisabled).toHaveBeenLastCalledWith('/work/other');
  });

  it('keeps memory on a loopback endpoint, with the switch set', () => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(true);

    expect(readEmbedConfig(LOOPBACK_ENV)?.baseUrl).toBe('http://127.0.0.1:11434/v1');
  });

  it('keeps a remote endpoint configured when the switch is not set', () => {
    expect(readEmbedConfig(REMOTE_ENV)?.baseUrl).toBe('https://embeddings.example.test/v1');
  });

  it('sends no request to a remote endpoint and names the switch in the error', async () => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(true);
    const fetchMock = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(embedTexts(REMOTE, ['private code'], FAST)).rejects.toThrow('disableExternalLLM');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends a remote endpoint its request when the switch is not set', async () => {
    const fetchMock = vi.fn(async () => new Response('bad input', { status: 400 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(embedTexts(REMOTE, ['private code'], FAST)).rejects.toThrow('HTTP 400');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('embeds through a loopback endpoint with the switch set', async () => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(true);
    server = await startFakeEmbeddingServer(64);
    const local: SemanticConfig = { provider: 'ollama', baseUrl: server.url, model: 'fake-embed', apiKey: undefined };

    const vectors = await embedTexts(local, ['local text'], FAST);

    expect(vectors).toHaveLength(1);
    expect(server.requests).toHaveLength(1);
  });
});

describe('disableExternalLLM in a subdirectory and the memory write guard', () => {
  const ENV_KEYS = ['OMC_MEMORY_GUARD', 'OMC_MEMORY_INDEX', 'OMC_EMBED_URL', 'OMC_EMBED_MODEL'] as const;
  const WRITE = { kind: 'wiki' as const, title: 'Deploy window', text: 'Deploys run on friday at noon.', tags: [], category: 'reference' as const };
  const saved: Record<string, string | undefined> = {};
  let root = '';
  let subdir = '';
  let restoreCwd: (() => void) | undefined;
  // The embedding endpoint answers 400, so a request is counted but the search falls back to keywords.
  const remoteFetch = () => vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response('bad input', { status: 400 }));
  let fetchMock: ReturnType<typeof remoteFetch>;

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    process.env.OMC_MEMORY_GUARD = '1';
    process.env.OMC_MEMORY_INDEX = '1';
    process.env.OMC_EMBED_URL = REMOTE_ENV.OMC_EMBED_URL;
    process.env.OMC_EMBED_MODEL = REMOTE_ENV.OMC_EMBED_MODEL;
    root = realpathSync(mkdtempSync(join(tmpdir(), 'embed-guard-')));
    execFileSync('git', ['init', '-q'], { cwd: root });
    clearWorktreeCache();
    subdir = join(root, 'packages', 'app');
    mkdirSync(subdir, { recursive: true });
    ingestKnowledge(root, { title: 'Deploy window', content: 'Deploys run on thursday at noon.', tags: [], category: 'reference' });
    fetchMock = remoteFetch();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    restoreCwd?.();
    restoreCwd = undefined;
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(root, { recursive: true, force: true });
    clearWorktreeCache();
  });

  it('sends nothing to a remote endpoint when the switch is set only in the working directory', async () => {
    vi.mocked(isExternalLLMDisabled).mockImplementation(dir => dir === subdir);

    await judgeMemoryWrite(root, root, WRITE, null, undefined, subdir);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends nothing when no working directory is given and the switch is set in process.cwd()', async () => {
    vi.mocked(isExternalLLMDisabled).mockImplementation(dir => dir === subdir);
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(subdir);
    restoreCwd = () => cwd.mockRestore();

    await judgeMemoryWrite(root, root, WRITE, null);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends the write to the remote endpoint once the switch is lifted', async () => {
    vi.mocked(isExternalLLMDisabled).mockImplementation(dir => dir === subdir);
    await judgeMemoryWrite(root, root, WRITE, null, undefined, subdir);
    expect(fetchMock).not.toHaveBeenCalled();

    vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
    await judgeMemoryWrite(root, root, WRITE, null, undefined, subdir);

    expect(fetchMock).toHaveBeenCalled();
    expect(String(fetchMock.mock.calls[0][0])).toContain('embeddings.example.test');
  });
});
