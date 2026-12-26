/**
 * Calibration of the duplicate verdict: a logistic regression (gradient descent with an L2 penalty) over issues labelled
 * `duplicate`. Each such issue is a draft; the issue it names as `duplicate of #N` is the positive pair, and the
 * highest-scored other issue that is not a duplicate of the same original is the negative. The model is kept in .omc/tracker/fit.json of the worktree root and read
 * by dupcheck.
 */

import { mkdirSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { atomicWriteJsonSync } from '../atomic-write.js';
import { getOmcRoot, resolveToWorktreeRoot } from '../worktree-paths.js';
import { listIssues, repoName, viewIssueComments, type GhRunner, type IssueRecord } from './gh.js';
import { featureVector, scoreIssues } from './score.js';

/** Order of the values in featureVector (score.ts). A model with another order is refused. */
export const FEATURE_NAMES = ['bm25', 'titleSim', 'frameScore', 'component', 'version', 'errorCode'];
export const MIN_DUPLICATE_PAIRS = 10;
const CALIBRATION_LIMIT = 200;
const ITERATIONS = 2000;
const LEARNING_RATE = 0.5;
const L2_PENALTY = 0.01;

export interface LogisticModel {
  features: string[];
  weights: number[];
  bias: number;
  samples: number;
  trainedAt: string;
}

export interface Sample {
  x: number[];
  y: 0 | 1;
}

export function sigmoid(z: number): number {
  return 1 / (1 + Math.exp(-z));
}

export function predict(model: LogisticModel, x: number[]): number {
  let z = model.bias;
  for (let i = 0; i < model.weights.length; i++) z += model.weights[i] * (x[i] ?? 0);
  return sigmoid(z);
}

export function fitLogistic(samples: Sample[]): { weights: number[]; bias: number } {
  if (samples.length === 0) throw new Error('fitLogistic needs at least one sample');
  const dim = samples[0].x.length;
  if (samples.some((sample) => sample.x.length !== dim)) throw new Error('fitLogistic: samples have different feature counts');
  const weights = new Array<number>(dim).fill(0);
  let bias = 0;
  for (let iteration = 0; iteration < ITERATIONS; iteration++) {
    const gradient = new Array<number>(dim).fill(0);
    let biasGradient = 0;
    for (const sample of samples) {
      let z = bias;
      for (let i = 0; i < dim; i++) z += weights[i] * sample.x[i];
      const error = sigmoid(z) - sample.y;
      for (let i = 0; i < dim; i++) gradient[i] += error * sample.x[i];
      biasGradient += error;
    }
    for (let i = 0; i < dim; i++) {
      weights[i] -= LEARNING_RATE * (gradient[i] / samples.length + L2_PENALTY * weights[i]);
    }
    bias -= LEARNING_RATE * (biasGradient / samples.length);
  }
  return { weights, bias };
}

export function trainModel(samples: Sample[], now: Date = new Date()): LogisticModel {
  const { weights, bias } = fitLogistic(samples);
  return { features: [...FEATURE_NAMES], weights, bias, samples: samples.length, trainedAt: now.toISOString() };
}

/** Share of samples on the right side of 0.5. */
export function accuracy(model: LogisticModel, samples: Sample[]): number {
  if (samples.length === 0) return 0;
  const correct = samples.filter((sample) => (predict(model, sample.x) >= 0.5 ? 1 : 0) === sample.y).length;
  return correct / samples.length;
}

/** The model file under the state directory of the worktree that holds cwd, so a calibration run from a subdirectory is read back. */
export function fitPath(cwd: string): string {
  return join(getOmcRoot(resolveToWorktreeRoot(cwd)), 'tracker', 'fit.json');
}

export function saveModel(cwd: string, model: LogisticModel): string {
  const file = fitPath(cwd);
  mkdirSync(dirname(file), { recursive: true });
  atomicWriteJsonSync(file, model);
  return file;
}

/** The stored model, or undefined when there is none. A model with other features is refused, not used silently. */
export function loadModel(cwd: string): LogisticModel | undefined {
  const file = fitPath(cwd);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const parsed = JSON.parse(text) as Partial<LogisticModel>;
  const valid =
    Array.isArray(parsed.features) &&
    parsed.features.join('|') === FEATURE_NAMES.join('|') &&
    Array.isArray(parsed.weights) &&
    parsed.weights.length === FEATURE_NAMES.length &&
    parsed.weights.every((weight) => typeof weight === 'number') &&
    typeof parsed.bias === 'number';
  if (!valid) throw new Error(`${file} does not match the current tracker features; run omc tracker calibrate again`);
  return parsed as LogisticModel;
}

export interface CalibrationData {
  samples: Sample[];
  duplicatePairs: number;
}

const DUPLICATE_OF = /\bduplicate\s+of\s+#(\d{1,7})\b/gi;

/** The numbers a text names as `duplicate of #N`. Other references (`related to #N`, `step #N`) are not originals. */
function duplicateOfNumbers(text: string): number[] {
  return [...text.matchAll(DUPLICATE_OF)].map((match) => Number(match[1]));
}

/** The original of a duplicate: `duplicate of #N` in its body, or else in one of its comments. */
async function originalOf(
  run: GhRunner,
  repo: string,
  duplicate: IssueRecord,
  known: ReadonlyMap<number, IssueRecord>,
): Promise<number | undefined> {
  const usable = (number: number): boolean => number !== duplicate.number && known.has(number);
  const inBody = duplicateOfNumbers(duplicate.body).find(usable);
  if (inBody !== undefined) return inBody;
  for (const comment of await viewIssueComments(run, repo, duplicate.number)) {
    const inComment = duplicateOfNumbers(comment).find(usable);
    if (inComment !== undefined) return inComment;
  }
  return undefined;
}

/** A negative is neither the original nor another duplicate of it: not labelled `duplicate`, and not naming the original in its body. */
function isNegative(issue: IssueRecord, original: number): boolean {
  if (issue.number === original) return false;
  if (issue.labels.some((label) => label.toLowerCase() === 'duplicate')) return false;
  return !duplicateOfNumbers(issue.body).includes(original);
}

/**
 * Pairs from the repository: for each issue labelled `duplicate` whose original is among the first CALIBRATION_LIMIT
 * issues, the original is the positive and the negative is the highest-scored issue that is not labelled `duplicate`
 * and does not name the same original. The draft is the duplicate
 * itself, scored against all other issues, so the references in its body are not used as a feature.
 */
export async function collectSamples(run: GhRunner): Promise<CalibrationData> {
  const repo = await repoName(run);
  const duplicates = await listIssues(run, repo, { label: 'duplicate', limit: CALIBRATION_LIMIT });
  const corpus = await listIssues(run, repo, { limit: CALIBRATION_LIMIT });
  const known = new Map(corpus.concat(duplicates).map((issue): [number, IssueRecord] => [issue.number, issue]));
  const pool = [...known.values()];
  const samples: Sample[] = [];
  let pairs = 0;
  for (const duplicate of duplicates) {
    const original = await originalOf(run, repo, duplicate, known);
    if (original === undefined) continue;
    const scored = scoreIssues(
      { title: duplicate.title, body: duplicate.body, frames: [] },
      pool.filter((issue) => issue.number !== duplicate.number),
      new Set(),
    );
    const positive = scored.find((item) => item.issue.number === original);
    // The hardest negative that is not a duplicate of the same original.
    const negative = scored.find((item) => isNegative(item.issue, original));
    if (positive === undefined || negative === undefined) continue;
    samples.push({ x: featureVector(positive), y: 1 }, { x: featureVector(negative), y: 0 });
    pairs += 1;
  }
  if (pairs < MIN_DUPLICATE_PAIRS) {
    throw new Error(
      `tracker calibrate needs at least ${MIN_DUPLICATE_PAIRS} duplicate-labelled issues whose original (named as "duplicate of #N") is among the first ${CALIBRATION_LIMIT} issues; found ${pairs}`,
    );
  }
  return { samples, duplicatePairs: pairs };
}

export async function calibrate(run: GhRunner, cwd: string): Promise<{ model: LogisticModel; file: string; duplicatePairs: number; accuracy: number }> {
  const data = await collectSamples(run);
  const model = trainModel(data.samples);
  const file = saveModel(cwd, model);
  return { model, file, duplicatePairs: data.duplicatePairs, accuracy: accuracy(model, data.samples) };
}
