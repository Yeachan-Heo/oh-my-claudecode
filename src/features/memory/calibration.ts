/**
 * Calibrates the similarity threshold for one embedding model.
 *
 * The caller supplies the embedding function, so this module makes no network calls and does not know which service
 * embeds. Each pair of the bundled public set is scored by cosine similarity. A threshold exists only when every
 * similar pair scores above every dissimilar pair; the threshold is the midpoint between those two extremes. Without
 * a threshold the caller keeps word-match order and uses vectors only to reorder hits.
 */
import calibrationData from './calibration-pairs.json' with { type: 'json' };

export interface CalibrationPair {
  id: string;
  lang: string;
  a: string;
  b: string;
  similar: boolean;
}

export interface CalibrationPairs {
  version: string;
  pairs: CalibrationPair[];
}

export const CALIBRATION_PAIRS: CalibrationPairs = calibrationData;

export type EmbedFn = (text: string) => ArrayLike<number> | Promise<ArrayLike<number>>;

export interface CalibrationInput {
  model: string;
  dimension: number;
  embed: EmbedFn;
}

export type CalibrationFailure = 'embed-failed' | 'dimension-mismatch' | 'invalid-vector' | 'not-separable';

interface CalibrationCommon {
  model: string;
  dimension: number;
  pairsVersion: string;
}

export type CalibrationResult = CalibrationCommon &
  (
    | { threshold: number; similarMin: number; dissimilarMax: number }
    | { threshold: null; reason: CalibrationFailure; detail: string }
  );

/** Stops calibration at the first text whose vector cannot be used. */
class CalibrationStop extends Error {
  readonly reason: CalibrationFailure;

  constructor(reason: CalibrationFailure, detail: string) {
    super(detail);
    this.reason = reason;
  }
}

export async function calibrateThreshold(input: CalibrationInput): Promise<CalibrationResult> {
  const common: CalibrationCommon = {
    model: input.model,
    dimension: input.dimension,
    pairsVersion: CALIBRATION_PAIRS.version,
  };
  try {
    const scored: { similar: boolean; score: number }[] = [];
    for (const pair of CALIBRATION_PAIRS.pairs) {
      const a = await embedChecked(input, pair.a);
      const b = await embedChecked(input, pair.b);
      scored.push({ similar: pair.similar, score: cosine(a, b) });
    }
    return separate(common, scored);
  } catch (error) {
    if (error instanceof CalibrationStop) {
      return { ...common, threshold: null, reason: error.reason, detail: error.message };
    }
    throw error;
  }
}

async function embedChecked(input: CalibrationInput, text: string): Promise<number[]> {
  let values: number[];
  try {
    values = Array.from(await input.embed(text));
  } catch (error) {
    throw new CalibrationStop('embed-failed', error instanceof Error ? error.message : String(error));
  }
  if (values.length !== input.dimension) {
    throw new CalibrationStop(
      'dimension-mismatch',
      `model returned ${values.length} values, expected ${input.dimension}`,
    );
  }
  let norm = 0;
  for (const value of values) {
    if (!Number.isFinite(value)) {
      throw new CalibrationStop('invalid-vector', 'model returned a value that is not a finite number');
    }
    norm += value * value;
  }
  if (norm === 0) {
    throw new CalibrationStop('invalid-vector', 'model returned a zero vector');
  }
  return values;
}

function separate(common: CalibrationCommon, scored: { similar: boolean; score: number }[]): CalibrationResult {
  let similarMin = Infinity;
  let dissimilarMax = -Infinity;
  for (const { similar, score } of scored) {
    if (similar) similarMin = Math.min(similarMin, score);
    else dissimilarMax = Math.max(dissimilarMax, score);
  }
  if (!Number.isFinite(similarMin) || !Number.isFinite(dissimilarMax) || similarMin <= dissimilarMax) {
    return {
      ...common,
      threshold: null,
      reason: 'not-separable',
      detail: `lowest similar score ${similarMin}, highest dissimilar score ${dissimilarMax}`,
    };
  }
  return {
    ...common,
    threshold: (similarMin + dissimilarMax) / 2,
    similarMin,
    dissimilarMax,
  };
}

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return dot / Math.sqrt(normA * normB);
}
