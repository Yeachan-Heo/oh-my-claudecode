/**
 * Similarity thresholds of embedding models, kept in the global OMC state: one record per model name, holding the dimension the
 * threshold was calibrated for, the threshold with the two scores it lies between, and the version of the calibration pairs it
 * came from. A record is used only for the same dimension and the same pairs version, so another model or dimension never reads
 * an old threshold. The file is written under a file lock and atomically with mode 0600, and is never overwritten when it cannot
 * be read. A damaged or unreadable file gives no threshold.
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { arrayOf, isNonEmptyString, isRecord } from '../../lib/stored-shape.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { CALIBRATION_PAIRS, type CalibrationResult } from './calibration.js';

export interface ModelThreshold {
  readonly model: string;
  readonly dimension: number;
  readonly threshold: number;
  readonly similarMin: number;
  readonly dissimilarMax: number;
  /** Version of the calibration pairs the threshold was computed from. */
  readonly pairsVersion: string;
  /** ISO time of the calibration. */
  readonly calibratedAt: string;
}

interface ThresholdStore {
  schemaVersion: 1;
  models: ModelThreshold[];
}

/** Thrown when the store is damaged or cannot be written, or when a calibration without a threshold is stored. The store is left unchanged. */
export class CalibrationStoreError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CalibrationStoreError';
  }
}

// Hooks load this module from an install without node_modules, so it checks by hand instead of with zod.
function modelOf(value: unknown): ModelThreshold | null {
  if (!isRecord(value)) return null;
  const { model, dimension, threshold, similarMin, dissimilarMax, pairsVersion, calibratedAt } = value;
  if (!isNonEmptyString(model) || typeof dimension !== 'number' || !Number.isInteger(dimension) || dimension < 1) return null;
  if (typeof threshold !== 'number' || typeof similarMin !== 'number' || typeof dissimilarMax !== 'number') return null;
  if (!isNonEmptyString(pairsVersion) || !isNonEmptyString(calibratedAt)) return null;
  return { model, dimension, threshold, similarMin, dissimilarMax, pairsVersion, calibratedAt };
}

// Hooks load this module from an install without node_modules, so it checks by hand instead of with zod.
function storeOf(value: unknown): ThresholdStore | null {
  if (!isRecord(value) || value.schemaVersion !== 1) return null;
  const models = arrayOf(value.models, modelOf);
  // One record per model name.
  if (models === null || new Set(models.map((entry) => entry.model)).size !== models.length) return null;
  return { schemaVersion: 1, models };
}

const STORE_FILE = 'semantic-thresholds.json';
const STORE_LOCK_TIMEOUT_MS = 5000;

export function thresholdStorePath(): string {
  return getGlobalOmcStatePath('memory', STORE_FILE);
}

function readStore(): ThresholdStore {
  const path = thresholdStorePath();
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schemaVersion: 1, models: [] };
    throw new CalibrationStoreError(`threshold store cannot be read: ${path}`);
  }
  const damaged = new CalibrationStoreError(`threshold store is damaged; it is left unchanged and gives no threshold: ${path}`);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw damaged;
  }
  const store = storeOf(json);
  if (store === null) throw damaged;
  return store;
}

// Runs mutate on the store under the file lock and writes the store back. A throw from mutate writes nothing.
function mutateStore(mutate: (store: ThresholdStore) => void): void {
  const path = thresholdStorePath();
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    withFileLockSync(
      lockPathFor(path),
      () => {
        const store = readStore();
        mutate(store);
        atomicWriteJsonSync(path, store, undefined, undefined, true);
      },
      { timeoutMs: STORE_LOCK_TIMEOUT_MS },
    );
  } catch (error) {
    if (error instanceof CalibrationStoreError) throw error;
    throw new CalibrationStoreError(`threshold store cannot be written: ${path}`, { cause: error });
  }
}

/**
 * The threshold calibrated for this model and dimension, or null when there is none: no record for the model, a record for another
 * dimension or calibration pairs version, or a store that cannot be read. A null leaves the caller on word-match order.
 */
export function readModelThreshold(model: string, dimension: number): number | null {
  let store: ThresholdStore;
  try {
    store = readStore();
  } catch (error) {
    if (error instanceof CalibrationStoreError) return null;
    throw error;
  }
  const entry = store.models.find((candidate) => candidate.model === model);
  if (entry === undefined || entry.dimension !== dimension || entry.pairsVersion !== CALIBRATION_PAIRS.version) return null;
  return entry.threshold;
}

/**
 * Stores the threshold of a calibration for its model, replacing the record of that model and keeping the others. A calibration
 * without a threshold is refused with CalibrationStoreError, and nothing is written.
 */
export function writeModelThreshold(result: CalibrationResult): void {
  if (result.threshold === null) {
    throw new CalibrationStoreError(`no threshold to store for model ${result.model}: ${result.reason}`);
  }
  const record: ModelThreshold = {
    model: result.model,
    dimension: result.dimension,
    threshold: result.threshold,
    similarMin: result.similarMin,
    dissimilarMax: result.dissimilarMax,
    pairsVersion: result.pairsVersion,
    calibratedAt: new Date().toISOString(),
  };
  mutateStore((store) => {
    store.models = store.models.filter((entry) => entry.model !== record.model);
    store.models.push(record);
  });
}
