/**
 * `omc memory semantic setup` against a stand-in for the embedding service: no request leaves the test. Each case checks what the
 * command shows before it sends, the consent it needs, the addresses and keys it keeps out of its output, the external switch, and
 * what it stores after a successful, failed or unseparated calibration.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CALIBRATION_PAIRS, type CalibrationResult } from '../../../features/memory/calibration.js';
import { readModelThreshold, thresholdStorePath, writeModelThreshold } from '../../../features/memory/calibration-store.js';
import type { EmbedConfig } from '../../../lib/embed-client.js';
import { registerMemorySemanticCommands, semanticSetupCommand, type SemanticSetupIo } from '../memory-semantic.js';

const SAVED_ENV = ['HOME', 'USERPROFILE', 'OMC_HOME'] as const;
const saved: Record<string, string | undefined> = {};
const SERVICE_URL = 'https://embeddings.example.test/v1';
const SERVICE_ENV: NodeJS.ProcessEnv = { OMC_EMBED_URL: SERVICE_URL, OMC_EMBED_MODEL: 'test-embed' };
const PAIR_COUNT = CALIBRATION_PAIRS.pairs.length;
const CALIBRATION_TEXTS = CALIBRATION_PAIRS.pairs.flatMap((pair) => [pair.a, pair.b]);
const LANGUAGES = [...new Set(CALIBRATION_PAIRS.pairs.map((pair) => pair.lang))];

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

function harness(service: FakeService, options: { answer?: string; stdinIsTTY?: boolean; env?: NodeJS.ProcessEnv } = {}) {
  const printed: string[] = [];
  const errors: string[] = [];
  const io: SemanticSetupIo = {
    cwd: root,
    root,
    env: options.env ?? { ...SERVICE_ENV },
    stdinIsTTY: options.stdinIsTTY ?? true,
    confirm: async () => options.answer ?? 'yes',
    embed: service.embed,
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

  it('registers the setup command under memory semantic', () => {
    const memory = new Command('memory');
    registerMemorySemanticCommands(memory);

    const setup = memory.commands.find((command) => command.name() === 'semantic')?.commands.find((command) => command.name() === 'setup');
    expect(setup).toBeDefined();
  });
});
