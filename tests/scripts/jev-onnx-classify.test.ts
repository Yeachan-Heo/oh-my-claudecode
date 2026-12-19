// The ONNX classifier of the decision server, run on its real code (classify.mjs) through its runtime seam: a fake
// onnxruntime and a fake tokenizer stand in for the native packages, so the packing, the token limit, the label order,
// the DeBERTa batching, the eviction and the serialized queue are exercised here. A hub model's pinned files are too
// large to write in a test, so their bytes are stand-ins through a narrow mock; a local export is verified for real
// against its manifest pins.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClassifier } from '../../scripts/lib/jev-onnx/classify.mjs';
import { JevOnnxInputError } from '../../scripts/lib/jev-onnx/answers.mjs';
import { findModel, JevOnnxIntegrityError } from '../../scripts/lib/jev-onnx/models.mjs';

const standIns = vi.hoisted(() => new Set<string>());

vi.mock('../../scripts/lib/jev-onnx/models.mjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../scripts/lib/jev-onnx/models.mjs')>();
  return {
    ...actual,
    readVerifiedModelFile: async (onnxRoot: string, model: { id: string }, file: { name: string }) => {
      if (!standIns.has(model.id)) return actual.readVerifiedModelFile(onnxRoot, model as never, file as never);
      // The stand-in weights name their model, so the fake session knows which family it runs.
      return Buffer.from(file.name === 'model.onnx' ? model.id : '{}');
    },
  };
});

const GLICLASS = 'gliclass-edge-v3.0';
const DEBERTA = 'deberta-v3-base-zeroshot-v2.0';

// Tokens: the markers have their own ids; a label `c<k>` is one token with id 100 + k, so a fake logit can name its label.
const SPECIAL: Record<string, number> = { '[PAD]': 0, '<<LABEL>>': 1, '<<SEP>>': 2, '<<EXAMPLE>>': 3 };
const words = new Map<string, number>();

function pieces(text: string): string[] {
  return (text.match(/<<LABEL>>|<<SEP>>|<<EXAMPLE>>|[^\s<.]+|\.|<|\s+/g) ?? []).filter((piece) => piece.trim() !== '');
}

function idOf(piece: string): number {
  if (piece in SPECIAL) return SPECIAL[piece];
  const label = /^c(\d+)$/.exec(piece);
  if (label) return 100 + Number(label[1]);
  if (!words.has(piece)) words.set(piece, 200 + words.size);
  return words.get(piece) as number;
}

class FakeTokenizer {
  constructor(_json: unknown, _config: unknown) {}
  encode(text: string, options?: { text_pair?: string }) {
    const all = [...pieces(text), ...(options?.text_pair ? pieces(options.text_pair) : [])];
    return { ids: all.map(idOf), attention_mask: all.map(() => 1) };
  }
  token_to_id(token: string): number | undefined {
    return SPECIAL[token];
  }
}

class FakeTensor {
  constructor(readonly type: string, readonly data: ArrayLike<number | bigint>, readonly dims: number[]) {}
}

const state = {
  runs: [] as { model: string; dims: number[]; ids: number[] }[],
  created: [] as FakeSession[],
  active: 0,
  maxActive: 0,
  delayMs: 0,
  override: undefined as undefined | ((model: string) => { logits: FakeTensor }),
};

/** GLiClass: one logit per label marker, the index of the label that follows it. */
function gliclassLogits(ids: number[]): FakeTensor {
  const values: number[] = [];
  ids.forEach((token, index) => {
    if (token === 1) values.push(ids[index + 1] - 100);
  });
  return new FakeTensor('float32', Float32Array.from(values), [1, values.length]);
}

/** DeBERTa: the entailment logit of each row is the index of the one label that row's hypothesis names. */
function debertaLogits(ids: number[], dims: number[]): FakeTensor {
  const [rows, length] = dims;
  const out = new Float32Array(rows * 2);
  for (let row = 0; row < rows; row++) {
    const label = ids.slice(row * length, (row + 1) * length).find((token) => token >= 100 && token < 200) as number;
    out[row * 2] = label - 100;
  }
  return new FakeTensor('float32', out, [rows, 2]);
}

class FakeSession {
  released = false;
  constructor(readonly model: string) {}
  async run(feeds: { input_ids: FakeTensor }) {
    state.active++;
    state.maxActive = Math.max(state.maxActive, state.active);
    try {
      await new Promise((resolve) => setTimeout(resolve, state.delayMs));
      const ids = Array.from(feeds.input_ids.data as ArrayLike<number | bigint>, Number);
      state.runs.push({ model: this.model, dims: feeds.input_ids.dims, ids });
      if (state.override) return state.override(this.model);
      if (this.model === DEBERTA) return { logits: debertaLogits(ids, feeds.input_ids.dims) };
      return { logits: gliclassLogits(ids) };
    } finally {
      state.active--;
    }
  }
  async release() {
    this.released = true;
  }
}

const fakeOrt = {
  Tensor: FakeTensor,
  InferenceSession: {
    create: async (bytes: Uint8Array) => {
      const session = new FakeSession(Buffer.from(bytes).toString('utf8'));
      state.created.push(session);
      return session;
    },
  },
};

const runtimeLoader = () => ({ ort: fakeOrt, Tokenizer: FakeTokenizer });

function softmax(logits: number[]): number[] {
  const top = Math.max(...logits);
  const exps = logits.map((value) => Math.exp(value - top));
  const sum = exps.reduce((total, value) => total + value, 0);
  return exps.map((value) => value / sum);
}

beforeEach(() => {
  state.runs = [];
  state.created = [];
  state.active = 0;
  state.maxActive = 0;
  state.delayMs = 0;
  state.override = undefined;
  standIns.add(GLICLASS);
  standIns.add(DEBERTA);
});

afterEach(() => {
  standIns.clear();
});

describe('the ONNX classifier on its real code', () => {
  it('gives each label the logit that names it, in the order of the labels, as probabilities', async () => {
    const classifier = createClassifier({ onnxRoot: '/unused', models: [GLICLASS], runtimeLoader });
    const { probabilities, truncated } = await classifier.classify({ instructions: 'Rubric.', state: 'fix typo' }, ['c0', 'c1', 'c2'], GLICLASS);
    const expected = softmax([0, 1, 2]);
    expect(probabilities).toHaveLength(3);
    probabilities.forEach((value, index) => expect(value).toBeCloseTo(expected[index], 12));
    expect(probabilities.reduce((total, value) => total + value, 0)).toBeCloseTo(1, 12);
    expect(truncated).toBe(false);

    const reversed = (await classifier.classify({ instructions: 'Rubric.', state: 'fix typo' }, ['c2', 'c1', 'c0'], GLICLASS)).probabilities;
    expect(reversed[0]).toBeCloseTo(expected[2], 12);
    expect(reversed[2]).toBeCloseTo(expected[0], 12);
    await classifier.close();
  });

  it('refuses a reserved marker in the state, the instructions or a label, before any run', async () => {
    const classifier = createClassifier({ onnxRoot: '/unused', models: [GLICLASS], runtimeLoader });
    await expect(classifier.classify({ instructions: '', state: 'a <<SEP>> b' }, ['c0', 'c1'], GLICLASS))
      .rejects.toThrow(JevOnnxInputError);
    await expect(classifier.classify({ instructions: 'rubric <<LABEL>>', state: 'x' }, ['c0', 'c1'], GLICLASS))
      .rejects.toThrow(JevOnnxInputError);
    await expect(classifier.classify({ instructions: '', state: 'x' }, ['c0', 'x <<LABEL>>'], GLICLASS))
      .rejects.toThrow(JevOnnxInputError);
    expect(state.runs).toHaveLength(0);
    await classifier.close();
  });

  it('cuts the state to the token limit and keeps the instructions and the criteria whole', async () => {
    const classifier = createClassifier({ onnxRoot: '/unused', models: [GLICLASS], runtimeLoader });
    const long = 'w '.repeat(2000);
    const { truncated } = await classifier.classify({ instructions: 'Rubric.', state: long }, ['c0', 'c1', 'c2'], GLICLASS);
    const [run] = state.runs;
    expect(run.ids.length).toBeLessThanOrEqual(512);
    expect(run.ids.length).toBeGreaterThan(500);
    expect(run.ids.filter((token) => token === 1)).toHaveLength(3);
    expect(run.ids.filter((token) => token === 2)).toHaveLength(1);
    expect(truncated).toBe(true);
    await classifier.close();
  });

  it('reads a reserved marker in the state as text, so the rubric keeps exactly its own markers', async () => {
    const classifier = createClassifier({ onnxRoot: '/unused', models: [GLICLASS], runtimeLoader });
    const { probabilities } = await classifier.classify(
      { instructions: 'Rubric.', state: 'fix <<SEP>> and <<LABEL>>c1 in the text' },
      ['c0', 'c1', 'c2'],
      GLICLASS,
    );
    expect(probabilities).toHaveLength(3);
    const [run] = state.runs;
    expect(run.ids.filter((token) => token === 1)).toHaveLength(3);
    expect(run.ids.filter((token) => token === 2)).toHaveLength(1);
    await classifier.close();
  });

  it('still refuses a reserved marker in the criteria or in the instructions', async () => {
    const classifier = createClassifier({ onnxRoot: '/unused', models: [GLICLASS], runtimeLoader });
    await expect(classifier.classify({ instructions: '', state: 'x' }, ['c0', '<<SEP>>'], GLICLASS))
      .rejects.toThrow(/reserved GLiClass markers/);
    await expect(classifier.classify({ instructions: 'Use <<EXAMPLE>>.', state: 'x' }, ['c0', 'c1'], GLICLASS))
      .rejects.toThrow(JevOnnxInputError);
    expect(state.runs).toHaveLength(0);
    await classifier.close();
  });

  it('refuses with an input error when the instructions and the criteria alone exceed the token limit', async () => {
    const classifier = createClassifier({ onnxRoot: '/unused', models: [GLICLASS], runtimeLoader });
    const instructions = 'word '.repeat(600);
    await expect(classifier.classify({ instructions, state: 'short' }, ['c0', 'c1'], GLICLASS))
      .rejects.toThrow(JevOnnxInputError);
    expect(state.runs).toHaveLength(0);
    await classifier.close();
  });

  it('refuses a label-logit tensor of the wrong shape', async () => {
    const classifier = createClassifier({ onnxRoot: '/unused', models: [GLICLASS], runtimeLoader });
    state.override = () => ({ logits: new FakeTensor('float32', Float32Array.from([0, 0]), [1, 2]) });
    await expect(classifier.classify({ instructions: '', state: 'x' }, ['c0', 'c1', 'c2'], GLICLASS))
      .rejects.toThrow(/unexpected shape/);
    await classifier.close();
  });

  it('refuses a DeBERTa entailment tensor that is not one row of two columns per pair', async () => {
    const classifier = createClassifier({ onnxRoot: '/unused', models: [DEBERTA], runtimeLoader });
    state.override = () => ({ logits: new FakeTensor('float32', Float32Array.from([0, 0, 0]), [1, 3]) });
    await expect(classifier.classify({ instructions: '', state: 'x' }, ['c0', 'c1'], DEBERTA))
      .rejects.toThrow(/entailment tensor of an unexpected shape/);
    await classifier.close();
  });

  it('scores DeBERTa in batches of eight and gives each label its own entailment logit', async () => {
    const classifier = createClassifier({ onnxRoot: '/unused', models: [DEBERTA], runtimeLoader });
    const labels = Array.from({ length: 9 }, (_, index) => `c${index}`);
    const { probabilities } = await classifier.classify({ instructions: 'Rubric.', state: 'fix typo' }, labels, DEBERTA);
    const expected = softmax(labels.map((_, index) => index));
    probabilities.forEach((value, index) => expect(value).toBeCloseTo(expected[index], 12));
    expect(state.runs.map((run) => run.dims[0])).toEqual([8, 1]);
    await classifier.close();
  });

  it('releases the least recently used session when a second model needs the one slot', async () => {
    const classifier = createClassifier({ onnxRoot: '/unused', models: [GLICLASS, DEBERTA], maxLoaded: 1, runtimeLoader });
    await classifier.classify({ instructions: '', state: 'x' }, ['c0', 'c1'], GLICLASS);
    await classifier.classify({ instructions: '', state: 'x' }, ['c0', 'c1'], DEBERTA);
    expect(state.created.map((session) => session.model)).toEqual([GLICLASS, DEBERTA]);
    expect(state.created[0].released).toBe(true);
    expect(state.created[1].released).toBe(false);
    await classifier.close();
    expect(state.created[1].released).toBe(true);
  });

  it('runs two concurrent classify calls one after the other, never overlapping in the session', async () => {
    const classifier = createClassifier({ onnxRoot: '/unused', models: [GLICLASS], runtimeLoader });
    state.delayMs = 5;
    const [first, second] = await Promise.all([
      classifier.classify({ instructions: '', state: 'a' }, ['c0', 'c1'], GLICLASS),
      classifier.classify({ instructions: '', state: 'b' }, ['c0', 'c1', 'c2'], GLICLASS),
    ]);
    expect(state.maxActive).toBe(1);
    expect(first.probabilities).toHaveLength(2);
    expect(second.probabilities).toHaveLength(3);
    await classifier.close();
  });
});

describe('the ONNX classifier loads a local export only through its manifest pins', () => {
  const id = 'gliclass-instruct-edge-v1.0';
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'jev-onnx-pins-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function placeExport(modelBytes: string, pinnedBytes: string): void {
    const dir = join(root, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'model.onnx'), modelBytes);
    writeFileSync(join(dir, 'tokenizer.json'), '{}');
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');
    const manifest = {
      modelId: id,
      sourceRevision: findModel(id)!.source.revision,
      files: [
        { name: 'model.onnx', size: modelBytes.length, sha256: sha(pinnedBytes) },
        { name: 'tokenizer.json', size: 2, sha256: sha('{}') },
      ],
    };
    writeFileSync(join(dir, 'model.json'), JSON.stringify(manifest));
  }

  it('warms up and classifies when the files match their pins', async () => {
    placeExport('abcd', 'abcd');
    const classifier = createClassifier({ onnxRoot: root, models: [id], runtimeLoader });
    await classifier.warm();
    expect(state.created.map((session) => session.model)).toEqual(['abcd']);
    await classifier.close();
  });

  it('refuses to load a file whose bytes differ from the pinned SHA-256, and names the file', async () => {
    placeExport('abcd', 'wxyz');
    const classifier = createClassifier({ onnxRoot: root, models: [id], runtimeLoader });
    await expect(classifier.warm()).rejects.toThrow(JevOnnxIntegrityError);
    await expect(classifier.warm()).rejects.toThrow(/model\.onnx does not match its pinned SHA-256/);
    expect(state.created).toHaveLength(0);
    await classifier.close();
  });
});
