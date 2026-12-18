import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { embedTexts, EMBED_BATCH_SIZE } from '../embedder.js';
import type { SemanticConfig } from '../config.js';
import { hashEmbed, startFakeEmbeddingServer, type FakeEmbeddingServer } from './fake-embedding-server.js';

const DIM = 64;
let server: FakeEmbeddingServer;

beforeEach(async () => {
  server = await startFakeEmbeddingServer(DIM);
});

afterEach(async () => {
  await server.close();
});

function config(overrides: Partial<SemanticConfig> = {}): SemanticConfig {
  return { provider: 'ollama', baseUrl: server.url, model: 'nomic-embed-text', apiKey: undefined, ...overrides };
}

const FAST = { retryBaseMs: 1 };

describe('embedTexts', () => {
  it('posts the inputs to the Ollama /api/embed route and returns the vectors in order', async () => {
    const vectors = await embedTexts(config(), ['login verifies a token', 'connect opens the database'], FAST);

    expect(server.requests).toHaveLength(1);
    expect(server.requests[0].path).toBe('/api/embed');
    expect(server.requests[0].body).toEqual({
      model: 'nomic-embed-text',
      input: ['login verifies a token', 'connect opens the database'],
    });
    expect(vectors).toHaveLength(2);
    expect(vectors[0]).toHaveLength(DIM);
  });

  it('posts to /v1/embeddings for openai-compatible and sorts the rows by index', async () => {
    server.reverseOpenAiRows = true;
    const cfg = config({ provider: 'openai-compatible' });
    const vectors = await embedTexts(cfg, ['alpha beta', 'gamma delta'], FAST);

    expect(server.requests[0].path).toBe('/v1/embeddings');
    expect(vectors).toEqual([hashEmbed('alpha beta', DIM), hashEmbed('gamma delta', DIM)]);
  });

  it('sends inputs in batches of 32', async () => {
    const inputs = Array.from({ length: 70 }, (_, i) => `chunk number ${i}`);
    const vectors = await embedTexts(config(), inputs, FAST);

    expect(EMBED_BATCH_SIZE).toBe(32);
    expect(server.requests.map((request) => request.body.input.length)).toEqual([32, 32, 6]);
    expect(vectors).toHaveLength(70);
  });

  it('retries a failing batch up to three times and then succeeds', async () => {
    server.failWith = [503, 429];
    const vectors = await embedTexts(config(), ['retry me'], FAST);

    expect(server.requests).toHaveLength(3);
    expect(vectors).toHaveLength(1);
  });

  it('gives up after three retries with the status of the last answer', async () => {
    server.failWith = [503, 503, 503, 503];

    await expect(embedTexts(config(), ['never works'], FAST)).rejects.toThrow('embedding provider returned HTTP 503');
    expect(server.requests).toHaveLength(4);
  });

  it('does not retry a client error', async () => {
    server.failWith = [401];

    await expect(embedTexts(config(), ['bad key'], FAST)).rejects.toThrow('embedding provider returned HTTP 401');
    expect(server.requests).toHaveLength(1);
  });

  it('names the provider URL when it cannot be reached', async () => {
    const closed = await startFakeEmbeddingServer(DIM);
    const url = closed.url;
    await closed.close();

    await expect(embedTexts(config({ baseUrl: url }), ['nobody home'], FAST)).rejects.toThrow(
      `embedding provider unreachable: ${url}`,
    );
  });

  it('treats a request over the time limit as unreachable', async () => {
    server.delayMs = 300;

    await expect(embedTexts(config(), ['too slow'], { retryBaseMs: 1, timeoutMs: 50 })).rejects.toThrow(
      'embedding provider unreachable',
    );
  });

  it('rejects a response that does not carry one vector per input', async () => {
    server.rawBody = JSON.stringify({ embeddings: [] });

    await expect(embedTexts(config(), ['one', 'two'], FAST)).rejects.toThrow('malformed response');
  });

  it('reports an answer that is not JSON as a malformed response', async () => {
    server.rawBody = '<html>gateway</html>';

    await expect(embedTexts(config(), ['not json'], FAST)).rejects.toThrow('malformed response');
  });

  it('masks secrets before the text leaves the machine', async () => {
    const key = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAA';
    await embedTexts(config(), [`const key = "${key}";`], FAST);

    const sent = JSON.stringify(server.requests[0].body);
    expect(sent).not.toContain('AAAAAAAAAAAAAAAAAAAA');
    expect(sent).toContain('[REDACTED]');
  });

  it('sends the key only as a bearer token when OMC_SEMANTIC_API_KEY is set', async () => {
    await embedTexts(config({ apiKey: 'key-1' }), ['with key'], FAST);
    await embedTexts(config(), ['without key'], FAST);

    expect(server.requests[0].headers.authorization).toBe('Bearer key-1');
    expect(server.requests[1].headers.authorization).toBeUndefined();
  });
});
