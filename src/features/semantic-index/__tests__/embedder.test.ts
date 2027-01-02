import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { fileURLToPath } from 'url';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as esbuild from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { embedTexts, EMBED_BATCH_SIZE } from '../embedder.js';
import type { SemanticConfig } from '../config.js';
import { hashEmbed, startFakeEmbeddingServer, type FakeEmbeddingServer } from './fake-embedding-server.js';
import { clearSecurityConfigCache, isExternalLLMDisabled } from '../../../lib/security-config.js';

vi.mock('../../../lib/security-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/security-config.js')>();
  return { ...actual, isExternalLLMDisabled: vi.fn(() => false) };
});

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

interface ErrorServer {
  url: string;
  /** Settles when the client drops the connection. */
  gone: Promise<void>;
  close: () => Promise<void>;
}

/**
 * A provider that answers every request with `status` and `body`. With `endless`, the body is never finished: it keeps
 * streaming until the client drops the connection, which `gone` reports.
 */
async function startErrorServer(status: number, body: string, endless = false): Promise<ErrorServer> {
  let markGone: () => void = () => undefined;
  const gone = new Promise<void>((resolve) => {
    markGone = resolve;
  });
  const server = createServer((req, res) => {
    req.resume();
    let timer: NodeJS.Timeout | undefined;
    res.on('error', () => undefined);
    res.on('close', () => {
      if (timer) clearInterval(timer);
      markGone();
    });
    res.writeHead(status, { 'content-type': 'text/plain' });
    if (!endless) {
      res.end(body);
      return;
    }
    res.write(body);
    timer = setInterval(() => {
      if (!res.destroyed) res.write('ab '.repeat(100));
    }, 5);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    gone,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** The message of the error that a request rejects with. */
async function failureMessage(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected the request to fail');
}

describe('embedTexts', () => {
  it('posts the inputs to the Ollama /api/embed route and returns the vectors in order', async () => {
    const vectors = await embedTexts(config(), ['login verifies a token', 'connect opens the database'], FAST);

    expect(server.requests).toHaveLength(1);
    expect(server.requests[0].path).toBe('/api/embed');
    expect(server.requests[0].body).toEqual({
      model: 'nomic-embed-text',
      input: ['login verifies a token', 'connect opens the database'],
    });
    expect(vectors).toEqual([hashEmbed('login verifies a token', DIM), hashEmbed('connect opens the database', DIM)]);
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

  it('does not follow a redirect, so the chunks are not sent to the redirect target', async () => {
    const other = await startFakeEmbeddingServer(DIM);
    try {
      server.redirectTo = `${other.url}/api/embed`;

      await expect(embedTexts(config(), ['private code'], FAST)).rejects.toThrow('embedding provider returned HTTP 307');
      expect(other.requests).toHaveLength(0);
    } finally {
      await other.close();
    }
  });

  it('gives up at once when the caller sets retries to 0', async () => {
    server.failWith = [503, 503];

    await expect(embedTexts(config(), ['one shot'], { retryBaseMs: 1, retries: 0 })).rejects.toThrow('HTTP 503');
    expect(server.requests).toHaveLength(1);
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

  it('orders OpenAI-compatible rows by their index, whatever the order they arrive in', async () => {
    server.rawBody = JSON.stringify({
      data: [
        { index: 1, embedding: [0, 1] },
        { index: 0, embedding: [1, 0] },
      ],
    });
    const vectors = await embedTexts(config({ provider: 'openai-compatible' }), ['one', 'two'], FAST);

    expect(vectors).toEqual([
      [1, 0],
      [0, 1],
    ]);
  });

  it('rejects an OpenAI-compatible row without an integer index', async () => {
    server.rawBody = JSON.stringify({
      data: [
        { index: 0, embedding: [1, 0] },
        { embedding: [0, 1] },
      ],
    });

    await expect(embedTexts(config({ provider: 'openai-compatible' }), ['one', 'two'], FAST)).rejects.toThrow(
      'a row has no integer index',
    );
  });

  it('rejects an OpenAI-compatible index that repeats', async () => {
    server.rawBody = JSON.stringify({
      data: [
        { index: 0, embedding: [1, 0] },
        { index: 0, embedding: [0, 1] },
      ],
    });

    await expect(embedTexts(config({ provider: 'openai-compatible' }), ['one', 'two'], FAST)).rejects.toThrow(
      'index 0 appears more than once',
    );
  });

  it('rejects an OpenAI-compatible index outside 0..count-1', async () => {
    server.rawBody = JSON.stringify({
      data: [
        { index: 0, embedding: [1, 0] },
        { index: 2, embedding: [0, 1] },
      ],
    });

    await expect(embedTexts(config({ provider: 'openai-compatible' }), ['one', 'two'], FAST)).rejects.toThrow(
      'index 2 is outside 0..1',
    );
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

describe('disableExternalLLM', () => {
  beforeEach(() => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(true);
  });

  afterEach(() => {
    vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
  });

  it('refuses a remote endpoint before any request is sent', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network in tests'));
    try {
      await expect(embedTexts(config({ baseUrl: 'http://203.0.113.7:11434' }), ['private code'], FAST)).rejects.toThrow(
        'the embedding endpoint is not a loopback address: blocked by security policy (disableExternalLLM)',
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('still embeds through a loopback address', async () => {
    const vectors = await embedTexts(config(), ['local text'], FAST);

    expect(server.requests).toHaveLength(1);
    expect(vectors).toEqual([hashEmbed('local text', DIM)]);
  });
});

describe('disableExternalLLM read from the checkout root', () => {
  let base = '';
  let previousCwd = '';

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('../../../lib/security-config.js')>('../../../lib/security-config.js');
    vi.mocked(isExternalLLMDisabled).mockImplementation(actual.isExternalLLMDisabled);
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-embed-')));
    previousCwd = process.cwd();
    vi.stubEnv('XDG_CONFIG_HOME', base);
  });

  afterEach(() => {
    process.chdir(previousCwd);
    vi.unstubAllEnvs();
    clearSecurityConfigCache();
    vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
    rmSync(base, { recursive: true, force: true });
  });

  it('refuses a remote endpoint when the checkout root sets the switch and the process runs in a subdirectory', async () => {
    const checkout = join(base, 'checkout');
    const subdir = join(checkout, 'packages', 'app');
    mkdirSync(join(checkout, '.claude'), { recursive: true });
    mkdirSync(subdir, { recursive: true });
    writeFileSync(join(checkout, '.claude', 'omc.jsonc'), '{"security":{"disableExternalLLM":true}}');
    execFileSync('git', ['init', '-q'], { cwd: checkout });
    process.chdir(subdir);
    clearSecurityConfigCache();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network in tests'));
    try {
      await expect(embedTexts(config({ baseUrl: 'http://203.0.113.7:11434' }), ['private code'], FAST)).rejects.toThrow(
        'the embedding endpoint is not a loopback address: blocked by security policy (disableExternalLLM)',
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('error detail of a failed answer', () => {
  const PREFIX = 'embedding provider returned HTTP 400: ';

  it('reads a bounded part of an endless body and drops the rest of the stream', async () => {
    const failing = await startErrorServer(400, 'ab '.repeat(100), true);
    try {
      const message = await failureMessage(embedTexts(config({ baseUrl: failing.url }), ['some text'], FAST));
      expect(message.startsWith(PREFIX)).toBe(true);
      await failing.gone;
    } finally {
      await failing.close();
    }
  });

  it('masks a key that crosses the 200-character cut as a whole', async () => {
    const head = 'ab '.repeat(64); // 192 characters, so the key starts before the cut and ends after it
    const failing = await startErrorServer(400, `${head}sk-ant-api03-${'B'.repeat(40)} tail`);
    try {
      const message = await failureMessage(embedTexts(config({ baseUrl: failing.url }), ['some text'], FAST));
      expect(message).toBe(`${PREFIX}${(head + 'sk-ant-[REDACTED] tail').slice(0, 200)}`);
    } finally {
      await failing.close();
    }
  });

  it('keeps no fragment of a key that the read limit cuts short', async () => {
    // The key starts at byte 4085, so the read of 4096 bytes ends after 'sk-ant-api0', a partial token no pattern masks.
    const body = `${'A'.repeat(3900)} ${'ab '.repeat(61)} sk-ant-api03-${'B'.repeat(40)} ${'ab '.repeat(2000)}`;
    const failing = await startErrorServer(400, body);
    try {
      const message = await failureMessage(embedTexts(config({ baseUrl: failing.url }), ['some text'], FAST));
      expect(message).toBe(`${PREFIX}[REDACTED] ${'ab '.repeat(61)} `);
    } finally {
      await failing.close();
    }
  });

  it('keeps no part of a dotted key that the read limit cuts in its tail', async () => {
    // The lead masks to 22 characters, so the key shows in the 200-character detail once its partial token is gone. The key
    // starts at byte 4050 and the read of 4096 bytes ends 21 bytes into its tail.
    const key = `0123456789abcdef01234567.${'Zq9-_'.repeat(8)}`;
    const body = `${'A'.repeat(3900)} ${'B'.repeat(40)} ${'ab '.repeat(36)}${key}${' tail'.repeat(500)}`;
    const failing = await startErrorServer(400, body);
    try {
      const message = await failureMessage(embedTexts(config({ baseUrl: failing.url }), ['some text'], FAST));
      expect(message).toBe(`${PREFIX}[REDACTED] [REDACTED] ${'ab '.repeat(36)}`);
    } finally {
      await failing.close();
    }
  });

  it('keeps no part of a Bearer token with dots and slashes that the read limit cuts', async () => {
    // The lead masks to 22 characters. 'Kx.9/' is the last part of the token that the read of 4096 bytes reaches.
    const body = `${'A'.repeat(3900)} ${'B'.repeat(40)} ${'ab '.repeat(47)} Bearer Kx.9/Lm+Qz3r${' tail'.repeat(500)}`;
    const failing = await startErrorServer(400, body);
    try {
      const message = await failureMessage(embedTexts(config({ baseUrl: failing.url }), ['some text'], FAST));
      expect(message).toBe(`${PREFIX}[REDACTED] [REDACTED] ${'ab '.repeat(47)} Bearer `);
    } finally {
      await failing.close();
    }
  });
});

describe('semantic index in the bundles', () => {
  // The bundles of scripts/build-mcp-server.mjs and scripts/build-cli.mjs run from bridge/, not from src/. A module
  // that is loaded at run time from a path relative to itself does not exist there, so the redaction module must be
  // bundled: esbuild then carries it in the output with no file beside it.
  it.each([
    ['the MCP server', 'src/mcp/standalone-server.ts'],
    ['the omc index command', 'src/cli/semantic-index.ts'],
  ])('bundles scripts/provider/lib/redact.cjs into %s', async (_name, entry) => {
    const root = fileURLToPath(new URL('../../../../', import.meta.url));
    const result = await esbuild.build({
      entryPoints: [`${root}${entry}`],
      bundle: true,
      platform: 'node',
      target: 'node18',
      format: 'cjs',
      write: false,
      logLevel: 'silent',
      metafile: true,
      define: { 'import.meta.url': 'importMetaUrl' },
      mainFields: ['module', 'main'],
      external: [
        'fs', 'path', 'os', 'util', 'stream', 'events', 'buffer', 'crypto', 'http', 'https', 'url',
        'child_process', 'assert', 'module', 'net', 'tls', 'dns', 'readline', 'tty', 'worker_threads',
        '@ast-grep/napi', 'better-sqlite3', 'node:sqlite',
        '@discordjs/rest', '@discordjs/voice', '@discordjs/ws', 'opusscript',
      ],
    });
    const inputs = Object.keys(result.metafile.inputs);

    expect(inputs.some((path) => path.endsWith('scripts/provider/lib/redact.cjs'))).toBe(true);
  }, 60_000);
});
