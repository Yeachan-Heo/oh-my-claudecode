/**
 * `omc memory semantic setup`: checks the embedding service named by OMC_EMBED_URL on the bundled public calibration pairs, and stores
 * the similarity threshold of its model. The command first shows the address and the text it will send, then sends them only after the
 * user types "yes" in a terminal. A refused address, a refused consent or a failed calibration stores nothing.
 *
 * Without OMC_EMBED_URL, under OMC_MEMORY=1, it asks only the local Ollama for its embedding models and prints the settings that use one.
 * It sends no text, installs nothing and downloads nothing.
 */
import { createInterface } from 'readline/promises';
import type { Command } from 'commander';
import { CALIBRATION_PAIRS, calibrateThreshold } from '../../features/memory/calibration.js';
import { readModelThreshold, writeModelThreshold } from '../../features/memory/calibration-store.js';
import { embedTexts, readEmbedConfig, type EmbedConfig } from '../../lib/embed-client.js';
import { memoryEgress } from '../../lib/external-policy.js';
import { terminalText } from '../../lib/terminal-text.js';
import { resolveSessionStateAnchor } from '../../lib/worktree-paths.js';
import type { MemoryEgress } from '../../../scripts/lib/memory-egress.mjs';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { commandMemoryRoot } from './memory.js';

/** Texts per embedding request, so a service with a small input limit still answers. */
const SETUP_BATCH_SIZE = 16;

/** The address of a local Ollama, probed only when OMC_EMBED_URL is not set. */
const LOCAL_OLLAMA_URL = 'http://127.0.0.1:11434';
/** Longest wait for the local Ollama, so a silent port does not hold the command. */
const PROBE_TIMEOUT_MS = 2000;
/** Embedding model names: the usual embedding families, and any name that says so. */
const EMBEDDING_MODEL_NAME = /embed|^(bge|all-minilm|mxbai|snowflake-arctic|e5|gte)/;
const EMBEDDING_FAMILIES = new Set(['bert', 'nomic-bert']);
/** Rerank models share the BERT family and the name prefixes of embedding models, so they are left out by name. */
const RERANK_MODEL_NAME = /rerank/i;

export interface SemanticSetupIo {
  readonly cwd: string;
  /** The memory root the external switch is read for, see memoryEgress. */
  readonly root: string;
  readonly env: NodeJS.ProcessEnv;
  readonly stdinIsTTY: boolean;
  readonly confirm: (question: string) => Promise<string>;
  /** The embedding request. The default is embedTexts; tests pass a stand-in for the service. */
  readonly embed: (config: EmbedConfig, inputs: string[]) => Promise<number[][]>;
  /** The base address of the local Ollama, probed without OMC_EMBED_URL. Tests pass a stand-in server. */
  readonly localOllamaUrl: string;
  readonly print: (line: string) => void;
  readonly printError: (line: string) => void;
}

export function defaultSemanticSetupIo(root: string): SemanticSetupIo {
  return {
    cwd: process.cwd(),
    root,
    env: process.env,
    stdinIsTTY: process.stdin.isTTY === true,
    confirm: async (question) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
    embed: embedTexts,
    localOllamaUrl: LOCAL_OLLAMA_URL,
    print: (line) => console.log(line),
    printError: (line) => console.error(line),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Every calibration text once, in pair order. These are the bundled public sentences, never memory content.
function calibrationTexts(): string[] {
  return CALIBRATION_PAIRS.pairs.flatMap((pair) => [pair.a, pair.b]);
}

async function embedAll(io: SemanticSetupIo, config: EmbedConfig, texts: string[]): Promise<Map<string, number[]>> {
  const vectors = new Map<string, number[]>();
  for (let start = 0; start < texts.length; start += SETUP_BATCH_SIZE) {
    const batch = texts.slice(start, start + SETUP_BATCH_SIZE);
    const answers = await io.embed(config, batch);
    batch.forEach((text, index) => {
      const vector = answers[index];
      if (vector === undefined) throw new Error('embedding service answered with too few vectors');
      vectors.set(text, vector);
    });
  }
  return vectors;
}

/**
 * A GET, or a POST with a JSON body, to the local Ollama, through the memory egress. Throws on a transport error, a timeout,
 * a redirect, a non-2xx status or a body that is not JSON.
 */
async function ollamaJson(egress: MemoryEgress, base: string, path: string, body?: { model: string }): Promise<unknown> {
  const response = await egress.fetch(`${base}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    // A redirect would send the request to an address the user did not name, so it is an error.
    redirect: 'error',
  }, 'allow');
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`HTTP ${response.status}`);
  }
  return response.json();
}

/** The embedding models named in an /api/tags answer, by name or by a BERT-style family. Chat and rerank models are not listed. */
function embeddingModelNames(tags: unknown): string[] {
  const models = (tags as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) throw new Error('the answer has no model list');
  const names: string[] = [];
  for (const item of models as { name?: unknown; details?: { family?: unknown } }[]) {
    if (typeof item?.name !== 'string' || RERANK_MODEL_NAME.test(item.name)) continue;
    const family = item.details?.family;
    const byFamily = typeof family === 'string' && EMBEDDING_FAMILIES.has(family);
    if (byFamily || EMBEDDING_MODEL_NAME.test(item.name.toLowerCase())) names.push(item.name);
  }
  return names;
}

/** The output size of a model, from the model_info of /api/show; null when Ollama does not report one. */
async function dimensionOf(egress: MemoryEgress, base: string, name: string): Promise<number | null> {
  let answer: unknown;
  try {
    answer = await ollamaJson(egress, base, '/api/show', { model: name });
  } catch {
    return null;
  }
  const info = (answer as { model_info?: Record<string, unknown> } | null)?.model_info;
  for (const [key, value] of Object.entries(info ?? {})) {
    if (key.endsWith('.embedding_length') && typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  }
  return null;
}

/**
 * Without OMC_EMBED_URL: lists the embedding models of the local Ollama and the settings that use one. Only the model list and the
 * size of each model are read; no text is sent, and nothing is installed or downloaded.
 */
async function showLocalOllama(io: SemanticSetupIo): Promise<number> {
  const base = io.localOllamaUrl;
  const egress = memoryEgress(io.cwd, io.root, { env: io.env });
  let names: string[];
  try {
    names = embeddingModelNames(await ollamaJson(egress, base, '/api/tags'));
  } catch (error) {
    io.printError(`no Ollama answered at ${base}: ${terminalText(errorMessage(error))}; OMC_EMBED_URL is not set, so no text was sent`);
    return 1;
  }
  if (names.length === 0) {
    io.printError(`Ollama at ${base} has no embedding model; install one in Ollama (for example: ollama pull bge-m3), then run this again`);
    return 1;
  }
  io.print(`Ollama at ${base} has ${names.length} embedding model(s). To use one, set these variables, then run "omc memory semantic setup":`);
  io.print(`  OMC_EMBED_URL=${base}/v1`);
  for (const name of names) {
    const dimension = await dimensionOf(egress, base, name);
    let status: string;
    if (dimension === null) status = 'dimension not reported';
    else if (readModelThreshold(name, dimension) === null) status = `dimension ${dimension}, no threshold stored for it yet`;
    else status = `dimension ${dimension}, threshold already stored`;
    io.print(`  OMC_EMBED_MODEL=${terminalText(name)}  (${status})`);
  }
  io.print('In bash: export NAME=value. In PowerShell: $env:NAME = "value".');
  io.print('To keep them, put them in the "env" block of Claude Code settings.json; hooks and tools read them from a new session.');
  return 0;
}

/** Runs the calibration and stores its threshold. Returns the exit code; nothing is stored unless the calibration finds a threshold. */
export async function semanticSetupCommand(io: SemanticSetupIo): Promise<number> {
  if (!io.env.OMC_EMBED_URL?.trim()) {
    if (memorySwitch('memory', io.env)) return showLocalOllama(io);
    io.printError('omc memory semantic setup: OMC_EMBED_URL is not set; no text was sent');
    return 2;
  }
  let config: EmbedConfig | null;
  try {
    config = readEmbedConfig(io.env, memoryEgress(io.cwd, io.root, { env: io.env }));
  } catch (error) {
    io.printError(`omc memory semantic setup: ${errorMessage(error)}; no text was sent`);
    return 2;
  }
  if (config === null) {
    io.printError('omc memory semantic setup: security.disableExternalLLM applies to this remote address, so it is not used; no text was sent');
    return 2;
  }

  const texts = calibrationTexts();
  const languages = [...new Set(CALIBRATION_PAIRS.pairs.map((pair) => pair.lang))].join(', ');
  io.print(`Service: ${config.baseUrl}`);
  io.print(`Model: ${config.model}`);
  io.print(`Text: ${texts.length} short public sentences in ${languages} (calibration pairs); no memory content is sent.`);
  if (!io.stdinIsTTY) {
    io.printError('omc memory semantic setup needs an interactive terminal (stdin is not a TTY); no text was sent');
    return 2;
  }
  const answer = await io.confirm(`Send this text to ${config.baseUrl} to calibrate model ${config.model}? Type "yes" to confirm: `);
  if (answer.trim() !== 'yes') {
    io.printError('not confirmed; no text was sent');
    return 1;
  }

  let vectors: Map<string, number[]>;
  try {
    vectors = await embedAll(io, config, texts);
  } catch (error) {
    io.printError(`embedding service failed: ${errorMessage(error)}; nothing was stored`);
    return 1;
  }
  // The dimension is the size of the first answer. Every other text is then checked against it by calibrateThreshold.
  const dimension = vectors.get(texts[0])?.length ?? 0;
  const result = await calibrateThreshold({
    model: config.model,
    dimension,
    embed: (text) => {
      const vector = vectors.get(text);
      if (vector === undefined) throw new Error('no vector for a calibration text');
      return vector;
    },
  });
  if (result.threshold === null) {
    io.printError(`calibration found no threshold for model ${config.model} (${result.reason}: ${result.detail}); nothing was stored`);
    return 1;
  }
  try {
    writeModelThreshold(result);
  } catch (error) {
    io.printError(`omc memory semantic setup: ${errorMessage(error)}; nothing was stored`);
    return 1;
  }
  io.print(`stored threshold ${result.threshold.toFixed(4)} for model ${config.model}, dimension ${result.dimension}`);
  return 0;
}

/** Registers `omc memory semantic setup` under the memory command. */
export function registerMemorySemanticCommands(memoryCmd: Command): void {
  const semanticCmd = memoryCmd
    .command('semantic')
    .description('Search by meaning: check the embedding service and store the similarity threshold of its model');

  semanticCmd
    .command('setup')
    .description('Calibrate the OMC_EMBED_URL model on public sentences, asking first; without OMC_EMBED_URL, list the local Ollama embedding models')
    .action(async () => {
      const root = commandMemoryRoot(() => resolveSessionStateAnchor(process.cwd()));
      if (root === null) {
        process.exitCode = 1;
        return;
      }
      process.exitCode = await semanticSetupCommand(defaultSemanticSetupIo(root));
    });
}
