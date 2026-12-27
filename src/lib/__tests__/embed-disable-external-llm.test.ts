import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SemanticConfig } from '../../features/semantic-index/config.js';
import { startFakeEmbeddingServer, type FakeEmbeddingServer } from '../../features/semantic-index/__tests__/fake-embedding-server.js';
import { embedTexts } from '../../features/semantic-index/embedder.js';
import { readEmbedConfig } from '../embed-client.js';
import { isExternalLLMDisabled } from '../security-config.js';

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
