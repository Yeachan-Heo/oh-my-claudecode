import { describe, expect, it } from 'vitest';
import { CALIBRATION_PAIRS, calibrateThreshold, type CalibrationPair, type EmbedFn } from '../calibration.js';

const LANGUAGES = ['en', 'pl', 'de', 'es', 'tr', 'ar', 'ja', 'zh'];

function unitVector(dimension: number, index: number): number[] {
  return Array.from({ length: dimension }, (_, i) => (i === index ? 1 : 0));
}

/**
 * Fake model with one basis vector per pair. Each pair gets its own index; the two texts of a pair get the vectors
 * chosen by `vectorsFor`. Texts are unique across the set, so each text maps to exactly one vector.
 */
function basisModel(vectorsFor: (pair: CalibrationPair, index: number) => [number[], number[]]): {
  dimension: number;
  embed: EmbedFn;
} {
  const dimension = CALIBRATION_PAIRS.pairs.length;
  const vectors = new Map<string, number[]>();
  CALIBRATION_PAIRS.pairs.forEach((pair, index) => {
    const [a, b] = vectorsFor(pair, index);
    vectors.set(pair.a, a);
    vectors.set(pair.b, b);
  });
  return {
    dimension,
    embed: (text) => {
      const vector = vectors.get(text);
      if (!vector) throw new Error(`no vector for text: ${text}`);
      return vector;
    },
  };
}

const n = CALIBRATION_PAIRS.pairs.length;

/** Similar pairs share a vector (cosine 1); dissimilar pairs have orthogonal texts (cosine 0). */
const separatingModel = () =>
  basisModel((pair, i) =>
    pair.similar
      ? [unitVector(n, i), unitVector(n, i)]
      : [unitVector(n, i), unitVector(n, (i + 1) % n)],
  );

describe('calibration pairs', () => {
  it('cover eight languages with three similar and three dissimilar pairs each', () => {
    expect(new Set(CALIBRATION_PAIRS.pairs.map((pair) => pair.lang))).toEqual(new Set(LANGUAGES));
    for (const lang of LANGUAGES) {
      const pairs = CALIBRATION_PAIRS.pairs.filter((pair) => pair.lang === lang);
      expect(pairs.filter((pair) => pair.similar)).toHaveLength(3);
      expect(pairs.filter((pair) => !pair.similar)).toHaveLength(3);
    }
  });

  it('have unique ids and texts, and ids that start with their language', () => {
    const ids = CALIBRATION_PAIRS.pairs.map((pair) => pair.id);
    const texts = CALIBRATION_PAIRS.pairs.flatMap((pair) => [pair.a, pair.b]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(texts).size).toBe(texts.length);
    for (const pair of CALIBRATION_PAIRS.pairs) {
      expect(pair.id.startsWith(`${pair.lang}-`)).toBe(true);
    }
  });

});

describe('calibrateThreshold', () => {
  it('returns the midpoint between the lowest similar and highest dissimilar score for a separating model', async () => {
    const model = separatingModel();
    const result = await calibrateThreshold({ model: 'good-model', dimension: model.dimension, embed: model.embed });

    expect(result).toEqual({
      model: 'good-model',
      dimension: n,
      pairsVersion: CALIBRATION_PAIRS.version,
      threshold: 0.5,
      similarMin: 1,
      dissimilarMax: 0,
    });
  });

  it('gives no threshold when similar and dissimilar pairs overlap', async () => {
    // Every text gets the same vector, so every pair scores 1.
    const result = await calibrateThreshold({ model: 'flat-model', dimension: 3, embed: () => [1, 1, 0] });

    expect(result).toMatchObject({
      model: 'flat-model',
      dimension: 3,
      pairsVersion: CALIBRATION_PAIRS.version,
      threshold: null,
      reason: 'not-separable',
    });
  });

  it('gives no threshold when dissimilar pairs score above similar ones', async () => {
    const model = basisModel((pair, i) =>
      pair.similar
        ? [unitVector(n, i), unitVector(n, (i + 1) % n)]
        : [unitVector(n, i), unitVector(n, i)],
    );
    const result = await calibrateThreshold({ model: 'inverted-model', dimension: model.dimension, embed: model.embed });

    expect(result).toMatchObject({ threshold: null, reason: 'not-separable' });
  });

  it('rejects a model that returns the wrong dimension, and stops at the first bad vector', async () => {
    let calls = 0;
    const result = await calibrateThreshold({
      model: 'wide-model',
      dimension: 8,
      embed: () => {
        calls += 1;
        return [1, 0, 0, 0, 0, 0, 0];
      },
    });

    expect(result).toMatchObject({
      model: 'wide-model',
      dimension: 8,
      pairsVersion: CALIBRATION_PAIRS.version,
      threshold: null,
      reason: 'dimension-mismatch',
    });
    expect(calls).toBe(1);
  });

  it('reports an embedding error as a failure without a threshold', async () => {
    const result = await calibrateThreshold({
      model: 'down-model',
      dimension: 2,
      embed: async () => {
        throw new Error('service unavailable');
      },
    });

    expect(result).toMatchObject({
      model: 'down-model',
      threshold: null,
      reason: 'embed-failed',
      detail: 'service unavailable',
    });
  });

  it('rejects a vector with a non-finite value', async () => {
    const result = await calibrateThreshold({ model: 'nan-model', dimension: 3, embed: () => [Number.NaN, 1, 0] });

    expect(result).toMatchObject({ threshold: null, reason: 'invalid-vector' });
  });

  it('rejects a zero vector', async () => {
    const result = await calibrateThreshold({ model: 'zero-model', dimension: 3, embed: () => [0, 0, 0] });

    expect(result).toMatchObject({ threshold: null, reason: 'invalid-vector' });
  });
});
