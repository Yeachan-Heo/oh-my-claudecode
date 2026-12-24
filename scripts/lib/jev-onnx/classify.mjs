/* global process */
/**
 * The ONNX classifier of the local decision server. It runs on CPU through onnxruntime-node and reads model tokenizers
 * with @huggingface/tokenizers. Both packages are installed by `omc jev-onnx install-runtime` into <onnx root>/runtime/,
 * not into OMC's own package, and they are loaded only when a classifier starts.
 *
 * GLiClass scores all labels in one pass: a softmax over the label logits. DeBERTa NLI scores each label as a hypothesis:
 * a softmax over the entailment logits.
 * Probabilities are model estimates, not calibrated guarantees; `omc jev-onnx probe` measures them on examples.
 *
 * Input shapes follow OpenClaw's ONNX plugin (MIT), extensions/onnx/src/model-loader.ts.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { JevOnnxInputError } from './answers.mjs';
import { findModel, readVerifiedModelFile, resolveModelFiles } from './models.mjs';

export const RUNTIME_PACKAGES = Object.freeze({
  'onnxruntime-node': '1.31.1',
  '@huggingface/tokenizers': '0.2.0',
});
export const DEFAULT_THREADS = 2;
export const DEFAULT_MAX_LOADED = 2;
const MAX_THREADS = 8;
const MAX_LOADED = 5;
const DEBERTA_BATCH = 8;
const RESERVED_MARKERS = /<<LABEL>>|<<SEP>>|<<EXAMPLE>>/;

/** The runtime packages are missing or cannot load. `omc jev-onnx install-runtime` installs them. */
export class JevOnnxRuntimeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'JevOnnxRuntimeError';
  }
}

/** A model the server cannot classify with (not in the catalog, or not served). */
export class JevOnnxUnsupportedModelError extends Error {
  constructor(message) {
    super(message);
    this.name = 'JevOnnxUnsupportedModelError';
  }
}

/**
 * Install the runtime packages, at their pinned versions, into <onnx root>/runtime/. Runs npm with its output shown; the
 * only network use of the decision server outside `download`.
 */
export function installRuntime(onnxRoot, { spawnFn = spawnSync } = {}) {
  const runtime = join(onnxRoot, 'runtime');
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const specs = Object.entries(RUNTIME_PACKAGES).map(([name, version]) => `${name}@${version}`);
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  // The install runs inside the runtime directory, so no path is in the argument list: on Windows npm.cmd runs through
  // a shell that splits its arguments at spaces and ampersands.
  const run = spawnFn(npm, ['install', '--prefix', '.', '--no-audit', '--no-fund', ...specs], {
    cwd: runtime,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (run.error || run.status !== 0) {
    throw new JevOnnxRuntimeError(`npm install of the runtime failed (exit ${run.status ?? 'none'})`);
  }
  return runtime;
}

/** Load the two runtime packages from <onnx root>/runtime/; a missing package is a JevOnnxRuntimeError. */
export function loadRuntime(onnxRoot) {
  const requireFromRuntime = createRequire(join(onnxRoot, 'runtime', 'package.json'));
  try {
    const ort = requireFromRuntime('onnxruntime-node');
    const tokenizers = requireFromRuntime('@huggingface/tokenizers');
    return { ort, Tokenizer: tokenizers.Tokenizer };
  } catch (error) {
    throw new JevOnnxRuntimeError(
      `the ONNX runtime is not installed or cannot load (${error.code ?? error.message}): run omc jev-onnx install-runtime`,
    );
  }
}

function softmax(logits) {
  if (logits.some((value) => !Number.isFinite(value))) throw new Error('the classifier returned non-finite logits');
  const top = Math.max(...logits);
  const exps = logits.map((value) => Math.exp(value - top));
  const sum = exps.reduce((total, value) => total + value, 0);
  return exps.map((value) => value / sum);
}

function encodeModelText(tokenizer, text, options) {
  const encoded = tokenizer.encode(text, options);
  if (
    !encoded
    || !Array.isArray(encoded.ids)
    || !Array.isArray(encoded.attention_mask)
    || encoded.ids.length === 0
    || encoded.ids.length !== encoded.attention_mask.length
    || encoded.attention_mask.some((mask) => mask !== 0 && mask !== 1)
  ) {
    throw new Error('the tokenizer returned invalid model inputs');
  }
  return { ids: encoded.ids, attention_mask: encoded.attention_mask };
}

function int64(ort, values, shape) {
  return new ort.Tensor('int64', BigInt64Array.from(values, BigInt), shape);
}

/** The first `length` characters of a text, not ending inside a surrogate pair. */
function prefixOf(text, length) {
  const code = text.charCodeAt(length - 1);
  const splits = length < text.length && code >= 0xd800 && code <= 0xdbff;
  return text.slice(0, splits ? length - 1 : length);
}

/** The instructions and the state of a classifier input as one text, with the state cut to its first `cut` characters. */
function textOf({ instructions, state }, cut) {
  return [instructions, prefixOf(state, cut)].filter((part) => part !== '').join('\n');
}

/**
 * The longest text the input can make that `fits` accepts: the state is cut to the longest prefix that fits. A token count
 * grows with the prefix, so a binary search finds it. Returns undefined when the instructions alone do not fit, since the
 * instructions are never cut. `truncated` says the state was cut.
 */
function fittingText(input, fits) {
  if (!fits(textOf(input, 0))) return undefined;
  let low = 0;
  let high = input.state.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(textOf(input, middle))) low = middle;
    else high = middle - 1;
  }
  return { text: textOf(input, low), truncated: low < input.state.length };
}

/**
 * The reserved GLiClass markers may not appear in the criteria or the instructions: they would rewrite the rubric. A marker
 * in the state is split by a zero-width space, so the tokenizer reads it as text and the rubric stays as it is.
 */
function checkReservedMarkers(input, labels) {
  const marked = (value) => RESERVED_MARKERS.test(value.normalize('NFKC'));
  if (labels.some((label) => !label.trim() || marked(label)) || marked(input.instructions)) {
    throw new JevOnnxInputError('the criteria and the instructions must not contain the reserved GLiClass markers');
  }
}

/** The state as text the tokenizer reads with no reserved marker in it (the state is NFKC-normalized only when it holds one). */
function splitReservedMarkers(state) {
  if (!RESERVED_MARKERS.test(state.normalize('NFKC'))) return state;
  return state.normalize('NFKC').replace(/<<(LABEL|SEP|EXAMPLE)>>/g, '<\u200B<$1>>');
}

/** GLiClass: the labels and the text are packed in one input; the logits are one per label. Resolves to `{logits, truncated}`. */
function gliclassScorer(ort, tokenizer, session, maxTokens) {
  const labelToken = tokenizer.token_to_id('<<LABEL>>');
  const separatorToken = tokenizer.token_to_id('<<SEP>>');
  const exampleToken = tokenizer.token_to_id('<<EXAMPLE>>');
  if (labelToken === undefined || separatorToken === undefined || labelToken === separatorToken) {
    throw new Error('the GLiClass tokenizer is missing its label and separator tokens');
  }
  return async (input, labels) => {
    checkReservedMarkers(input, labels);
    const safe = { instructions: input.instructions, state: splitReservedMarkers(input.state) };
    const packedOf = (text) => `${labels.map((label) => `<<LABEL>>${label}`).join('')}<<SEP>>${text}`;
    const text = fittingText(safe, (candidate) => encodeModelText(tokenizer, packedOf(candidate)).ids.length <= maxTokens);
    if (text === undefined) {
      throw new JevOnnxInputError(`the instructions and the criteria alone exceed the GLiClass ${maxTokens}-token limit`);
    }
    const encoded = encodeModelText(tokenizer, packedOf(text.text));
    const labelCount = encoded.ids.filter((token) => token === labelToken).length;
    const separatorCount = encoded.ids.filter((token) => token === separatorToken).length;
    if (labelCount !== labels.length || separatorCount !== 1 || (exampleToken !== undefined && encoded.ids.includes(exampleToken))) {
      throw new JevOnnxInputError('the GLiClass input changes the number of rubric markers');
    }
    const shape = [1, encoded.ids.length];
    const output = await session.run({
      input_ids: int64(ort, encoded.ids, shape),
      attention_mask: int64(ort, encoded.attention_mask, shape),
    });
    const scores = output.logits;
    if (!scores || scores.type !== 'float32' || scores.dims.length !== 2 || scores.dims[0] !== 1
      || scores.dims[1] !== labels.length || scores.data.length !== labels.length) {
      throw new Error('GLiClass returned a label-logit tensor of an unexpected shape');
    }
    return { logits: Array.from(scores.data), truncated: text.truncated };
  };
}

/** DeBERTa NLI: each label is a hypothesis paired with the text; the entailment logit is the label's score. Resolves to `{logits, truncated}`. */
function debertaScorer(ort, tokenizer, session, maxTokens) {
  const pad = tokenizer.token_to_id('[PAD]');
  if (pad === undefined) throw new Error('the DeBERTa tokenizer is missing its padding token');
  return async (input, labels) => {
    const pairsOf = (text) => labels.map((label) => encodeModelText(tokenizer, text, { text_pair: `This example is ${label}.`, add_special_tokens: true }));
    const text = fittingText(input, (candidate) => pairsOf(candidate).every((pair) => pair.ids.length <= maxTokens));
    if (text === undefined) {
      throw new JevOnnxInputError(`the instructions and the criteria alone exceed the DeBERTa ${maxTokens}-token limit`);
    }
    const pairs = pairsOf(text.text);
    const logits = [];
    for (let offset = 0; offset < pairs.length; offset += DEBERTA_BATCH) {
      const batch = pairs.slice(offset, offset + DEBERTA_BATCH);
      const length = Math.max(...batch.map((pair) => pair.ids.length));
      const ids = new BigInt64Array(batch.length * length).fill(BigInt(pad));
      const attention = new BigInt64Array(ids.length);
      batch.forEach((pair, row) => {
        ids.set(BigInt64Array.from(pair.ids, BigInt), row * length);
        attention.set(BigInt64Array.from(pair.attention_mask, BigInt), row * length);
      });
      const shape = [batch.length, length];
      const output = await session.run({
        input_ids: new ort.Tensor('int64', ids, shape),
        attention_mask: new ort.Tensor('int64', attention, shape),
      });
      const scores = output.logits;
      if (!scores || scores.type !== 'float32' || scores.dims.length !== 2 || scores.dims[0] !== batch.length
        || scores.dims[1] !== 2 || scores.data.length !== batch.length * 2) {
        throw new Error('DeBERTa returned an entailment tensor of an unexpected shape');
      }
      for (let row = 0; row < batch.length; row++) logits.push(scores.data[row * 2]);
    }
    return { logits, truncated: text.truncated };
  };
}

/**
 * A classifier for the given models. `models` lists the model ids the server answers with; the first one is the default.
 * At most `maxLoaded` sessions stay in memory (the least recently used is released). Calls run one at a time.
 *
 * classify({ instructions, state }, labels, modelId) resolves to `{ probabilities, truncated }`: one probability per label,
 * in the order of labels, and whether the state was cut to the model's token limit (the instructions and the labels are
 * never cut).
 * warm() loads the runtime and the first `maxLoaded` models, so that a missing runtime or a bad file fails at startup.
 */
export function createClassifier({
  onnxRoot,
  models,
  threads = DEFAULT_THREADS,
  maxLoaded = DEFAULT_MAX_LOADED,
  runtimeLoader = loadRuntime,
}) {
  if (!Array.isArray(models) || models.length === 0) throw new JevOnnxUnsupportedModelError('at least one model is required');
  if (!Number.isInteger(threads) || threads < 1 || threads > MAX_THREADS) {
    throw new JevOnnxUnsupportedModelError(`threads must be an integer 1-${MAX_THREADS}, got ${threads}`);
  }
  if (!Number.isInteger(maxLoaded) || maxLoaded < 1 || maxLoaded > MAX_LOADED) {
    throw new JevOnnxUnsupportedModelError(`maxLoaded must be an integer 1-${MAX_LOADED}, got ${maxLoaded}`);
  }
  for (const id of models) {
    const model = findModel(id);
    if (!model) throw new JevOnnxUnsupportedModelError(`unknown model ${id}`);
  }

  const sessions = new Map();
  let runtime;
  let queue = Promise.resolve();

  async function loadEntry(id) {
    const model = findModel(id);
    const files = await resolveModelFiles(onnxRoot, model);
    const bytes = new Map();
    for (const file of files) {
      if (['model.onnx', 'tokenizer.json', 'tokenizer_config.json'].includes(file.name)) {
        bytes.set(file.name, await readVerifiedModelFile(onnxRoot, model, file));
      }
    }
    const tokenizerBytes = bytes.get('tokenizer.json');
    if (!tokenizerBytes || !bytes.get('model.onnx')) throw new Error(`${id} has no model.onnx or tokenizer.json`);
    const configBytes = bytes.get('tokenizer_config.json');
    const tokenizer = new runtime.Tokenizer(
      JSON.parse(tokenizerBytes.toString('utf8')),
      configBytes ? JSON.parse(configBytes.toString('utf8')) : {},
    );
    const session = await runtime.ort.InferenceSession.create(bytes.get('model.onnx'), {
      executionProviders: ['cpu'],
      intraOpNumThreads: threads,
      interOpNumThreads: 1,
      logSeverityLevel: 3,
    });
    const scorer = model.family === 'gliclass'
      ? gliclassScorer(runtime.ort, tokenizer, session, model.maxTokens)
      : debertaScorer(runtime.ort, tokenizer, session, model.maxTokens);
    return { session, scorer };
  }

  async function acquire(id) {
    runtime ??= runtimeLoader(onnxRoot);
    const existing = sessions.get(id);
    if (existing) {
      sessions.delete(id);
      sessions.set(id, existing);
      return existing;
    }
    if (sessions.size >= maxLoaded) {
      const [oldest, entry] = sessions.entries().next().value;
      sessions.delete(oldest);
      await entry.session.release();
    }
    const entry = await loadEntry(id);
    sessions.set(id, entry);
    return entry;
  }

  function serialized(task) {
    const run = queue.then(task);
    queue = run.then(() => undefined, () => undefined);
    return run;
  }

  return {
    models: Object.freeze([...models]),
    warm() {
      return serialized(async () => {
        for (const id of models.slice(0, maxLoaded)) await acquire(id);
      });
    },
    classify(input, labels, modelId = models[0]) {
      if (!models.includes(modelId)) throw new JevOnnxUnsupportedModelError(`${modelId} is not served`);
      return serialized(async () => {
        const entry = await acquire(modelId);
        const { logits, truncated } = await entry.scorer(input, labels);
        return { probabilities: softmax(logits), truncated };
      });
    },
    async close() {
      await queue;
      const entries = [...sessions.values()];
      sessions.clear();
      for (const entry of entries) await entry.session.release();
    },
  };
}
