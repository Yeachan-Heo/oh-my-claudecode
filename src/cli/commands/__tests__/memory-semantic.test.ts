/**
 * `omc memory semantic setup` against a stand-in for the embedding service: no request leaves the test. Each case checks what the
 * command shows before it sends, the consent it needs, the addresses and keys it keeps out of its output, the external switch, and
 * what it stores after a successful, failed or unseparated calibration. Without OMC_EMBED_URL and under OMC_MEMORY=1 the local Ollama is
 * probed on a stand-in server on loopback, which answers the model list and each model's size and records every request.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CALIBRATION_PAIRS, type CalibrationResult } from '../../../features/memory/calibration.js';
import { readModelThreshold, thresholdStorePath, writeModelThreshold } from '../../../features/memory/calibration-store.js';
import { embedTexts, type EmbedConfig } from '../../../lib/embed-client.js';
import { registerMemorySemanticCommands, semanticSetupCommand, type SemanticSetupIo } from '../memory-semantic.js';

const SAVED_ENV = ['HOME', 'USERPROFILE', 'OMC_HOME'] as const;
const saved: Record<string, string | undefined> = {};
const SERVICE_URL = 'https://embeddings.example.test/v1';
const SERVICE_ENV: NodeJS.ProcessEnv = { OMC_EMBED_URL: SERVICE_URL, OMC_EMBED_MODEL: 'test-embed' };
const PAIR_COUNT = CALIBRATION_PAIRS.pairs.length;
const CALIBRATION_TEXTS = CALIBRATION_PAIRS.pairs.flatMap((pair) => [pair.a, pair.b]);
const LANGUAGES = [...new Set(CALIBRATION_PAIRS.pairs.map((pair) => pair.lang))];
/** Nothing listens here: a refused connection, so a test that reaches the probe without a local server fails at once. */
const UNREACHABLE_OLLAMA_URL = 'http://127.0.0.1:1';
const OLLAMA_ENV: NodeJS.ProcessEnv = { OMC_MEMORY: '1' };

let home: string;
let root: string;

beforeEach(() => {
  for (const key of SAVED_ENV) saved[key] = process.env[key];
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-semantic-home-')));
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-semantic-root-')));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_HOME = join(home, 'omc');
});

afterEach(() => {
  for (const key of SAVED_ENV) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

function unit(index: number): number[] {
  return Array.from({ length: PAIR_COUNT }, (_, i) => (i === index ? 1 : 0));
}

/** Similar pairs share one vector (cosine 1); dissimilar pairs have orthogonal texts (cosine 0): the pairs separate. */
function separatingVectors(): Map<string, number[]> {
  const vectors = new Map<string, number[]>();
  CALIBRATION_PAIRS.pairs.forEach((pair, index) => {
    vectors.set(pair.a, unit(index));
    vectors.set(pair.b, pair.similar ? unit(index) : unit((index + 1) % PAIR_COUNT));
  });
  return vectors;
}

/** Every text gets the same vector, so similar and dissimilar pairs score alike and no threshold exists. */
function uniformVectors(): Map<string, number[]> {
  return new Map<string, number[]>(CALIBRATION_TEXTS.map((text): [string, number[]] => [text, unit(0)]));
}

/** A calibration that found a threshold, stored before a test that must keep it. */
function calibrated(model: string, dimension: number, threshold: number): CalibrationResult {
  return { model, dimension, pairsVersion: CALIBRATION_PAIRS.version, threshold, similarMin: 1, dissimilarMax: 0 };
}

interface FakeService {
  /** The texts of each request, in order. */
  readonly calls: string[][];
  /** The configuration of each request. */
  readonly configs: EmbedConfig[];
  readonly embed: (config: EmbedConfig, inputs: string[]) => Promise<number[][]>;
}

function fakeService(vectors: Map<string, number[]>, failure?: Error): FakeService {
  const calls: string[][] = [];
  const configs: EmbedConfig[] = [];
  return {
    calls,
    configs,
    embed: async (config, inputs) => {
      calls.push([...inputs]);
      configs.push(config);
      if (failure) throw failure;
      return inputs.map((text) => {
        const vector = vectors.get(text);
        if (vector === undefined) throw new Error(`unknown calibration text: ${text}`);
        return vector;
      });
    },
  };
}

function harness(
  service: FakeService,
  options: {
    answer?: string;
    stdinIsTTY?: boolean;
    env?: NodeJS.ProcessEnv;
    localOllamaUrl?: string;
    embed?: SemanticSetupIo['embed'];
  } = {},
) {
  const printed: string[] = [];
  const errors: string[] = [];
  const io: SemanticSetupIo = {
    cwd: root,
    root,
    env: options.env ?? { ...SERVICE_ENV },
    stdinIsTTY: options.stdinIsTTY ?? true,
    confirm: async () => options.answer ?? 'yes',
    embed: options.embed ?? service.embed,
    localOllamaUrl: options.localOllamaUrl ?? UNREACHABLE_OLLAMA_URL,
    print: (line) => {
      printed.push(line);
    },
    printError: (line) => {
      errors.push(line);
    },
  };
  return { io, printed, errors };
}

/** Turns on security.disableExternalLLM for the project directory, the way a project file does. */
function holdExternalServices(dir: string): void {
  mkdirSync(join(dir, '.claude'), { recursive: true });
  writeFileSync(join(dir, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
}

interface Answer {
  readonly status: number;
  readonly body: unknown;
  /** The Location header of a redirect. */
  readonly location?: string;
}

/** Answers a request by its key, "METHOD /path", with the parsed JSON body of the request. */
type Answerer = (key: string, body: unknown) => Answer;

const NOT_FOUND: Answer = { status: 404, body: { error: 'not found' } };

interface FakeEngine {
  readonly url: string;
  /** The key of each request, in order. */
  readonly requests: string[];
}

const engines: { server: Server }[] = [];

/** A stand-in server on 127.0.0.1 on a free port. Every request is recorded by its key, then answered by `answer`. */
async function startEngine(answer: Answerer): Promise<FakeEngine> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const key = `${req.method} ${req.url}`;
      requests.push(key);
      const text = Buffer.concat(chunks).toString('utf8');
      const reply = answer(key, text ? JSON.parse(text) : undefined);
      res.writeHead(reply.status, { 'content-type': 'application/json', ...(reply.location ? { location: reply.location } : {}) });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  engines.push({ server });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, requests };
}

/** Answers the keys of the map; any other request gets 404. */
function routes(map: Record<string, Answer>): Answerer {
  return (key) => map[key] ?? NOT_FOUND;
}

function tags(...models: { name: string; family: string }[]): Answer {
  return { status: 200, body: { models: models.map((model) => ({ name: model.name, details: { family: model.family } })) } };
}

function modelInfo(dimension: number): Answer {
  return { status: 200, body: { model_info: { 'general.architecture': 'bert', 'bert.embedding_length': dimension } } };
}

/** The address of a port that nothing listens on now: a server that was started and closed. */
async function closedPortUrl(): Promise<string> {
  const engine = await startEngine(routes({}));
  const server = engines.pop()?.server;
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  return engine.url;
}

describe('omc memory semantic setup', () => {
  it('shows the address and the text before the first request, and sends only the calibration pairs', async () => {
    const service = fakeService(separatingVectors());
    const h = harness(service);
    const atConfirm: { printed: string[]; calls: number }[] = [];
    const io: SemanticSetupIo = {
      ...h.io,
      confirm: async () => {
        atConfirm.push({ printed: [...h.printed], calls: service.calls.length });
        return 'yes';
      },
    };

    const code = await semanticSetupCommand(io);

    expect(code).toBe(0);
    expect(atConfirm).toHaveLength(1);
    expect(atConfirm[0].calls).toBe(0);
    expect(atConfirm[0].printed).toContain(`Service: ${SERVICE_URL}`);
    expect(atConfirm[0].printed.join('\n')).toContain(`${CALIBRATION_TEXTS.length} short public sentences in ${LANGUAGES.join(', ')}`);
    expect(service.calls.flat().sort()).toEqual([...CALIBRATION_TEXTS].sort());
    expect(service.calls.length).toBe(Math.ceil(CALIBRATION_TEXTS.length / 16));
  });

  it('sends nothing and stores nothing when the answer is not yes', async () => {
    const service = fakeService(separatingVectors());
    const h = harness(service, { answer: 'no' });

    const code = await semanticSetupCommand(h.io);

    expect(code).toBe(1);
    expect(service.calls).toHaveLength(0);
    expect(h.errors.join('\n')).toContain('no text was sent');
    expect(existsSync(thresholdStorePath())).toBe(false);
  });

  it('refuses without a terminal, and sends nothing', async () => {
    const service = fakeService(separatingVectors());
    const h = harness(service, { stdinIsTTY: false });

    const code = await semanticSetupCommand(h.io);

    expect(code).toBe(2);
    expect(service.calls).toHaveLength(0);
    expect(h.errors.join('\n')).toContain('interactive terminal');
    expect(existsSync(thresholdStorePath())).toBe(false);
  });

  it('refuses an address with a username or password, sends nothing, and never prints the password', async () => {
    const service = fakeService(separatingVectors());
    const h = harness(service, { env: { OMC_EMBED_URL: 'https://user:s3cret-pass@embeddings.example.test/v1', OMC_EMBED_MODEL: 'test-embed' } });

    const code = await semanticSetupCommand(h.io);

    expect(code).toBe(2);
    expect(service.calls).toHaveLength(0);
    expect([...h.printed, ...h.errors].join('\n')).not.toContain('s3cret-pass');
    expect(h.errors.join('\n')).toContain('username or password');
  });

  it('sends the key in its header only, and never prints it', async () => {
    const service = fakeService(separatingVectors());
    const h = harness(service, {
      env: { ...SERVICE_ENV, OMC_EMBED_KEY_ENV: 'EMBED_KEY', EMBED_KEY: 'sk-test-9f3a' },
    });

    const code = await semanticSetupCommand(h.io);

    expect(code).toBe(0);
    expect(service.configs[0]?.apiKey).toBe('sk-test-9f3a');
    expect([...h.printed, ...h.errors].join('\n')).not.toContain('sk-test-9f3a');
  });

  it('refuses a remote address under security.disableExternalLLM, and sends nothing', async () => {
    holdExternalServices(root);
    const service = fakeService(separatingVectors());
    const h = harness(service);

    const code = await semanticSetupCommand(h.io);

    expect(code).toBe(2);
    expect(service.calls).toHaveLength(0);
    expect(h.errors.join('\n')).toContain('security.disableExternalLLM');
    expect(existsSync(thresholdStorePath())).toBe(false);
  });

  it('keeps a literal loopback address under security.disableExternalLLM', async () => {
    holdExternalServices(root);
    const service = fakeService(separatingVectors());
    const h = harness(service, { env: { OMC_EMBED_URL: 'http://127.0.0.1:11434/v1', OMC_EMBED_MODEL: 'local-embed' } });

    const code = await semanticSetupCommand(h.io);

    expect(code).toBe(0);
    expect(service.configs[0]?.baseUrl).toBe('http://127.0.0.1:11434/v1');
    expect(readModelThreshold('local-embed', PAIR_COUNT)).toBe(0.5);
  });

  it('refuses when OMC_EMBED_URL is not set, and sends nothing', async () => {
    const service = fakeService(separatingVectors());
    const h = harness(service, { env: {} });

    const code = await semanticSetupCommand(h.io);

    expect(code).toBe(2);
    expect(service.calls).toHaveLength(0);
    expect(h.errors.join('\n')).toContain('OMC_EMBED_URL is not set');
  });

  it('stores the threshold of a separating calibration, for its model and dimension', async () => {
    const h = harness(fakeService(separatingVectors()));

    const code = await semanticSetupCommand(h.io);

    expect(code).toBe(0);
    expect(h.printed).toContain(`stored threshold 0.5000 for model test-embed, dimension ${PAIR_COUNT}`);
    expect(readModelThreshold('test-embed', PAIR_COUNT)).toBe(0.5);
  });

  it('uses the stored threshold only for its own model and dimension', async () => {
    const h = harness(fakeService(separatingVectors()));
    await semanticSetupCommand(h.io);

    expect(readModelThreshold('other-embed', PAIR_COUNT)).toBeNull();
    expect(readModelThreshold('test-embed', PAIR_COUNT + 1)).toBeNull();
  });

  it('keeps the stored threshold and stores nothing when the service fails', async () => {
    writeModelThreshold(calibrated('test-embed', PAIR_COUNT, 0.62));
    const before = readFileSync(thresholdStorePath(), 'utf8');
    const h = harness(fakeService(separatingVectors(), new Error('embedding endpoint answered HTTP 503')));

    const code = await semanticSetupCommand(h.io);

    expect(code).toBe(1);
    expect(h.errors.join('\n')).toContain('nothing was stored');
    expect(readFileSync(thresholdStorePath(), 'utf8')).toBe(before);
    expect(readModelThreshold('test-embed', PAIR_COUNT)).toBe(0.62);
  });

  it('stores nothing when the service fails on the first request', async () => {
    const h = harness(fakeService(separatingVectors(), new Error('fetch failed')));

    const code = await semanticSetupCommand(h.io);

    expect(code).toBe(1);
    expect(h.errors.join('\n')).toContain('nothing was stored');
    expect(existsSync(thresholdStorePath())).toBe(false);
  });

  it('stores nothing when the pairs do not separate, and keeps the stored threshold', async () => {
    writeModelThreshold(calibrated('test-embed', PAIR_COUNT, 0.62));
    const before = readFileSync(thresholdStorePath(), 'utf8');
    const h = harness(fakeService(uniformVectors()));

    const code = await semanticSetupCommand(h.io);

    expect(code).toBe(1);
    expect(h.errors.join('\n')).toContain('not-separable');
    expect(h.errors.join('\n')).toContain('nothing was stored');
    expect(readFileSync(thresholdStorePath(), 'utf8')).toBe(before);
  });

  it('calibrates a configured OpenAI-compatible address over HTTP, with no local probe', async () => {
    const vectors = separatingVectors();
    const engine = await startEngine((key, body) => {
      if (key !== 'POST /v1/embeddings') return NOT_FOUND;
      const input = (body as { input: string[] }).input;
      return { status: 200, body: { data: input.map((text, index) => ({ index, embedding: vectors.get(text) })) } };
    });
    const h = harness(fakeService(new Map()), {
      env: { OMC_EMBED_URL: `${engine.url}/v1`, OMC_EMBED_MODEL: 'test-embed' },
      embed: embedTexts,
    });

    const code = await semanticSetupCommand(h.io);

    expect(code).toBe(0);
    expect(h.printed).toContain(`stored threshold 0.5000 for model test-embed, dimension ${PAIR_COUNT}`);
    expect(readModelThreshold('test-embed', PAIR_COUNT)).toBe(0.5);
    expect(engine.requests.length).toBe(Math.ceil(CALIBRATION_TEXTS.length / 16));
    expect(engine.requests.every((key) => key === 'POST /v1/embeddings')).toBe(true);
  });

  it('registers the setup command under memory semantic', () => {
    const memory = new Command('memory');
    registerMemorySemanticCommands(memory);

    const setup = memory.commands.find((command) => command.name() === 'semantic')?.commands.find((command) => command.name() === 'setup');
    expect(setup).toBeDefined();
  });
});

describe('omc memory semantic setup without OMC_EMBED_URL', () => {
  afterEach(async () => {
    await Promise.all(engines.splice(0).map(({ server }) => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    })));
  });

  it('says that no Ollama answers on the local address, and sends nothing', async () => {
    const h = harness(fakeService(new Map()), { env: OLLAMA_ENV, localOllamaUrl: await closedPortUrl() });

    const code = await semanticSetupCommand(h.io);

    expect(code).toBe(1);
    expect(h.errors.join('\n')).toContain('no Ollama answered at');
    expect(h.errors.join('\n')).toContain('no text was sent');
    expect(h.printed).toEqual([]);
  });

  it('gives up on a local address that does not answer in time', async () => {
    const silent = createServer();
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const { port } = silent.address() as AddressInfo;
    try {
      const h = harness(fakeService(new Map()), { env: OLLAMA_ENV, localOllamaUrl: `http://127.0.0.1:${port}` });

      expect(await semanticSetupCommand(h.io)).toBe(1);
      expect(h.errors.join('\n')).toContain('no Ollama answered at');
    } finally {
      silent.closeAllConnections();
      await new Promise<void>((resolve) => silent.close(() => resolve()));
    }
  }, 10_000);

  it('does not follow a redirect of the local Ollama, and sends nothing to its target', async () => {
    const elsewhere = await startEngine(routes({ 'GET /api/tags': tags({ name: 'bge-m3:latest', family: 'bert' }) }));
    const engine = await startEngine(routes({ 'GET /api/tags': { status: 302, body: {}, location: `${elsewhere.url}/api/tags` } }));
    const h = harness(fakeService(new Map()), { env: OLLAMA_ENV, localOllamaUrl: engine.url });

    expect(await semanticSetupCommand(h.io)).toBe(1);
    expect(h.errors.join('\n')).toContain('no Ollama answered at');
    expect(engine.requests).toEqual(['GET /api/tags']);
    expect(elsewhere.requests).toEqual([]);
  });

  it('does not follow a temporary redirect of the size request, so no model name reaches its target', async () => {
    const elsewhere = await startEngine(routes({}));
    const engine = await startEngine(
      routes({
        'GET /api/tags': tags({ name: 'bge-m3:latest', family: 'bert' }),
        'POST /api/show': { status: 307, body: {}, location: `${elsewhere.url}/api/show` },
      }),
    );
    const h = harness(fakeService(new Map()), { env: OLLAMA_ENV, localOllamaUrl: engine.url });

    expect(await semanticSetupCommand(h.io)).toBe(0);
    expect(h.printed).toContain('  OMC_EMBED_MODEL=bge-m3:latest  (dimension not reported)');
    expect(engine.requests).toEqual(['GET /api/tags', 'POST /api/show']);
    expect(elsewhere.requests).toEqual([]);
  });

  it('says so when the local Ollama has no embedding model, and installs nothing', async () => {
    const engine = await startEngine(routes({ 'GET /api/tags': tags({ name: 'llama3.2:latest', family: 'llama' }) }));
    const h = harness(fakeService(new Map()), { env: OLLAMA_ENV, localOllamaUrl: engine.url });

    expect(await semanticSetupCommand(h.io)).toBe(1);
    expect(h.errors.join('\n')).toContain('has no embedding model');
    expect(engine.requests).toEqual(['GET /api/tags']);
  });

  it('lists bge-m3 with its size and the settings that use it, and sends no text', async () => {
    const engine = await startEngine(
      routes({
        'GET /api/tags': tags({ name: 'bge-m3:latest', family: 'bert' }, { name: 'llama3.2:latest', family: 'llama' }),
        'POST /api/show': modelInfo(1024),
      }),
    );
    const h = harness(fakeService(new Map()), { env: OLLAMA_ENV, localOllamaUrl: engine.url });

    expect(await semanticSetupCommand(h.io)).toBe(0);
    expect(h.printed).toContain(`  OMC_EMBED_URL=${engine.url}/v1`);
    expect(h.printed).toContain('  OMC_EMBED_MODEL=bge-m3:latest  (dimension 1024, no threshold stored for it yet)');
    expect(h.printed.join('\n')).not.toContain('llama3.2');
    expect(h.printed.join('\n')).toContain('"env" block of Claude Code settings.json');
    expect(engine.requests).toEqual(['GET /api/tags', 'POST /api/show']);
    expect(existsSync(thresholdStorePath())).toBe(false);
  });

  it('lists no rerank model, since it is not an embedding model', async () => {
    const engine = await startEngine(
      routes({
        'GET /api/tags': tags({ name: 'bge-reranker-v2-m3:latest', family: 'bert' }, { name: 'bge-m3:latest', family: 'bert' }),
        'POST /api/show': modelInfo(1024),
      }),
    );
    const h = harness(fakeService(new Map()), { env: OLLAMA_ENV, localOllamaUrl: engine.url });

    expect(await semanticSetupCommand(h.io)).toBe(0);
    expect(h.printed.join('\n')).not.toContain('reranker');
    expect(h.printed).toContain('  OMC_EMBED_MODEL=bge-m3:latest  (dimension 1024, no threshold stored for it yet)');
    expect(engine.requests).toEqual(['GET /api/tags', 'POST /api/show']);
  });

  it('prints a model name with control characters as escapes', async () => {
    const engine = await startEngine(
      routes({
        'GET /api/tags': tags({ name: 'bge-m3\u001b[2J:latest', family: 'bert' }),
        'POST /api/show': modelInfo(1024),
      }),
    );
    const h = harness(fakeService(new Map()), { env: OLLAMA_ENV, localOllamaUrl: engine.url });

    expect(await semanticSetupCommand(h.io)).toBe(0);
    expect(h.printed.join('\n')).not.toContain('\u001b');
    expect(h.printed).toContain('  OMC_EMBED_MODEL=bge-m3\\x1b[2J:latest  (dimension 1024, no threshold stored for it yet)');
  });

  it('reports a threshold stored for the dimension it was calibrated for', async () => {
    writeModelThreshold(calibrated('bge-m3:latest', 1024, 0.61));
    const engine = await startEngine(
      routes({ 'GET /api/tags': tags({ name: 'bge-m3:latest', family: 'bert' }), 'POST /api/show': modelInfo(1024) }),
    );
    const h = harness(fakeService(new Map()), { env: OLLAMA_ENV, localOllamaUrl: engine.url });

    expect(await semanticSetupCommand(h.io)).toBe(0);
    expect(h.printed).toContain('  OMC_EMBED_MODEL=bge-m3:latest  (dimension 1024, threshold already stored)');
  });

  it('does not report a threshold stored for another dimension of the same model', async () => {
    writeModelThreshold(calibrated('bge-m3:latest', 1024, 0.61));
    const engine = await startEngine(
      routes({ 'GET /api/tags': tags({ name: 'bge-m3:latest', family: 'bert' }), 'POST /api/show': modelInfo(384) }),
    );
    const h = harness(fakeService(new Map()), { env: OLLAMA_ENV, localOllamaUrl: engine.url });

    expect(await semanticSetupCommand(h.io)).toBe(0);
    expect(h.printed).toContain('  OMC_EMBED_MODEL=bge-m3:latest  (dimension 384, no threshold stored for it yet)');
  });

  it('lists a model whose size Ollama does not report', async () => {
    const engine = await startEngine(
      routes({
        'GET /api/tags': tags({ name: 'nomic-embed-text:latest', family: 'nomic-bert' }),
        'POST /api/show': { status: 500, body: { error: 'boom' } },
      }),
    );
    const h = harness(fakeService(new Map()), { env: OLLAMA_ENV, localOllamaUrl: engine.url });

    expect(await semanticSetupCommand(h.io)).toBe(0);
    expect(h.printed).toContain('  OMC_EMBED_MODEL=nomic-embed-text:latest  (dimension not reported)');
  });

  it('reports a failed answer of the local Ollama, and sends nothing more', async () => {
    const engine = await startEngine(routes({ 'GET /api/tags': { status: 500, body: { error: 'server crashed' } } }));
    const h = harness(fakeService(new Map()), { env: OLLAMA_ENV, localOllamaUrl: engine.url });

    expect(await semanticSetupCommand(h.io)).toBe(1);
    expect(h.errors.join('\n')).toContain('no Ollama answered at');
    expect(h.errors.join('\n')).toContain('HTTP 500');
    expect(engine.requests).toEqual(['GET /api/tags']);
  });

  it('does not take an OpenAI-compatible server on the Ollama address for Ollama', async () => {
    const engine = await startEngine(
      routes({ 'GET /v1/models': { status: 200, body: { object: 'list', data: [{ id: 'text-embedding-x' }] } } }),
    );
    const h = harness(fakeService(new Map()), { env: OLLAMA_ENV, localOllamaUrl: engine.url });

    expect(await semanticSetupCommand(h.io)).toBe(1);
    expect(h.errors.join('\n')).toContain('no Ollama answered at');
    expect(engine.requests).toEqual(['GET /api/tags']);
  });

  it('without the memory switch, refuses as before and does not look at the local address', async () => {
    const engine = await startEngine(routes({ 'GET /api/tags': tags({ name: 'bge-m3:latest', family: 'bert' }) }));
    const h = harness(fakeService(new Map()), { env: {}, localOllamaUrl: engine.url });

    expect(await semanticSetupCommand(h.io)).toBe(2);
    expect(h.errors.join('\n')).toContain('OMC_EMBED_URL is not set; no text was sent');
    expect(engine.requests).toEqual([]);
  });
});
