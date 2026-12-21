/**
 * Scores recorded model answers against the sources that should have been proposed. Each answer goes through the
 * same check as `scan`, so the score measures the model and the checks together. Precision and recall are summed
 * over all samples, and a ratio with no items in its denominator is null.
 */

import { parseAnswer, type BatchMessage } from "./scan.js";
import { CommitmentError, EXIT_REFUSED } from "./store.js";

export interface EvalSample {
  messages: BatchMessage[];
  /** The model answer as it was recorded; `scan` would receive the same text. */
  modelOutput: string;
  /** Sources of the owner's promises that should be proposed. */
  expected: string[];
}

export interface EvalReport {
  samples: number;
  /** Samples whose answer failed the answer check as a whole; they propose nothing. */
  invalidAnswers: number;
  expected: number;
  predicted: number;
  truePositives: number;
  precision: number | null;
  recall: number | null;
}

/** Reads the samples file: `{"samples":[{"messages":[...],"modelOutput":"...","expected":["tg:1:42"]}]}`. */
export function loadSamples(text: string): EvalSample[] {
  const data = JSON.parse(text) as { samples?: unknown };
  if (!Array.isArray(data.samples)) {
    throw new CommitmentError('eval file must hold {"samples": [...]}', EXIT_REFUSED);
  }
  return data.samples.map((sample: Partial<EvalSample>) => {
    if (
      !Array.isArray(sample.messages) ||
      typeof sample.modelOutput !== "string" ||
      !Array.isArray(sample.expected) ||
      !sample.expected.every((source) => typeof source === "string")
    ) {
      throw new CommitmentError("each eval sample needs messages, modelOutput and expected", EXIT_REFUSED);
    }
    return { messages: sample.messages, modelOutput: sample.modelOutput, expected: sample.expected };
  });
}

export function evaluate(samples: readonly EvalSample[]): EvalReport {
  let invalidAnswers = 0;
  let expectedTotal = 0;
  let predictedTotal = 0;
  let truePositives = 0;

  for (const sample of samples) {
    const expected = new Set(sample.expected);
    expectedTotal += expected.size;

    let predicted = new Set<string>();
    try {
      predicted = new Set(parseAnswer(sample.modelOutput, sample.messages).proposals.map((item) => item.source));
    } catch (error) {
      if (!(error instanceof CommitmentError)) throw error;
      invalidAnswers++;
    }
    predictedTotal += predicted.size;
    for (const source of predicted) {
      if (expected.has(source)) truePositives++;
    }
  }

  return {
    samples: samples.length,
    invalidAnswers,
    expected: expectedTotal,
    predicted: predictedTotal,
    truePositives,
    precision: predictedTotal === 0 ? null : truePositives / predictedTotal,
    recall: expectedTotal === 0 ? null : truePositives / expectedTotal,
  };
}
