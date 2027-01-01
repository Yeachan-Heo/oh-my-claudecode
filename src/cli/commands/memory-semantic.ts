/**
 * `omc memory semantic setup`: checks the embedding service named by OMC_EMBED_URL on the bundled public calibration pairs, and stores
 * the similarity threshold of its model. The command first shows the address and the text it will send, then sends them only after the
 * user types "yes" in a terminal. A refused address, a refused consent or a failed calibration stores nothing.
 */
import { createInterface } from 'readline/promises';
import type { Command } from 'commander';
import { CALIBRATION_PAIRS, calibrateThreshold } from '../../features/memory/calibration.js';
import { writeModelThreshold } from '../../features/memory/calibration-store.js';
import { embedTexts, readEmbedConfig, type EmbedConfig } from '../../lib/embed-client.js';
import { memoryEgress } from '../../lib/external-policy.js';
import { resolveSessionStateAnchor } from '../../lib/worktree-paths.js';
import { commandMemoryRoot } from './memory.js';

/** Texts per embedding request, so a service with a small input limit still answers. */
const SETUP_BATCH_SIZE = 16;

export interface SemanticSetupIo {
  readonly cwd: string;
  /** The memory root the external switch is read for, see memoryEgress. */
  readonly root: string;
  readonly env: NodeJS.ProcessEnv;
  readonly stdinIsTTY: boolean;
  readonly confirm: (question: string) => Promise<string>;
  /** The embedding request. The default is embedTexts; tests pass a stand-in for the service. */
  readonly embed: (config: EmbedConfig, inputs: string[]) => Promise<number[][]>;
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

/** Runs the calibration and stores its threshold. Returns the exit code; nothing is stored unless the calibration finds a threshold. */
export async function semanticSetupCommand(io: SemanticSetupIo): Promise<number> {
  if (!io.env.OMC_EMBED_URL?.trim()) {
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
    .description('Calibrate the similarity threshold of the OMC_EMBED_URL model on public sentences; asks before anything is sent')
    .action(async () => {
      const root = commandMemoryRoot(() => resolveSessionStateAnchor(process.cwd()));
      if (root === null) {
        process.exitCode = 1;
        return;
      }
      process.exitCode = await semanticSetupCommand(defaultSemanticSetupIo(root));
    });
}
