/**
 * Threshold store: one threshold per model, used only for its dimension and calibration pairs version, kept out of the way of
 * other models, refused for a failed calibration, and never overwritten when the file is damaged. Each test uses its own state
 * root through OMC_HOME and HOME.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CALIBRATION_PAIRS, type CalibrationResult } from '../calibration.js';
import { CalibrationStoreError, readModelThreshold, thresholdStorePath, writeModelThreshold } from '../calibration-store.js';

const SAVED_ENV = ['HOME', 'USERPROFILE', 'OMC_HOME'] as const;
const saved: Record<string, string | undefined> = {};
let home: string;

beforeEach(() => {
  for (const key of SAVED_ENV) saved[key] = process.env[key];
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-threshold-home-')));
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
});

function calibrated(model: string, dimension: number, threshold = 0.5): CalibrationResult {
  return { model, dimension, pairsVersion: CALIBRATION_PAIRS.version, threshold, similarMin: 1, dissimilarMax: 0 };
}

function failed(model: string, dimension: number): CalibrationResult {
  return {
    model,
    dimension,
    pairsVersion: CALIBRATION_PAIRS.version,
    threshold: null,
    reason: 'not-separable',
    detail: 'lowest similar score 0, highest dissimilar score 1',
  };
}

describe('readModelThreshold and writeModelThreshold', () => {
  it('gives no threshold, and creates no file, before any calibration', () => {
    expect(readModelThreshold('test-embed', 8)).toBeNull();
    expect(existsSync(thresholdStorePath())).toBe(false);
  });

  it('returns the stored threshold for the same model and dimension', () => {
    writeModelThreshold(calibrated('test-embed', 8, 0.62));

    expect(readModelThreshold('test-embed', 8)).toBe(0.62);
  });

  it('gives no threshold for another model, so it never uses the old one', () => {
    writeModelThreshold(calibrated('test-embed', 8));

    expect(readModelThreshold('other-embed', 8)).toBeNull();
  });

  it('gives no threshold for another dimension of the same model', () => {
    writeModelThreshold(calibrated('test-embed', 8));

    expect(readModelThreshold('test-embed', 16)).toBeNull();
  });

  it('gives no threshold when the calibration pairs have changed since the threshold was stored', () => {
    writeModelThreshold(calibrated('test-embed', 8));
    const path = thresholdStorePath();
    const store = JSON.parse(readFileSync(path, 'utf8')) as { models: { pairsVersion: string }[] };
    store.models[0].pairsVersion = 'an-older-version';
    writeFileSync(path, JSON.stringify(store));

    expect(readModelThreshold('test-embed', 8)).toBeNull();
  });

  it('replaces the threshold of the same model and keeps the thresholds of the others', () => {
    writeModelThreshold(calibrated('model-a', 8, 0.4));
    writeModelThreshold(calibrated('model-b', 4, 0.7));
    writeModelThreshold(calibrated('model-a', 8, 0.55));

    expect(readModelThreshold('model-a', 8)).toBe(0.55);
    expect(readModelThreshold('model-b', 4)).toBe(0.7);
    const store = JSON.parse(readFileSync(thresholdStorePath(), 'utf8')) as { models: { model: string }[] };
    expect(store.models.map((entry) => entry.model).sort()).toEqual(['model-a', 'model-b']);
  });

  it('refuses a failed calibration and writes nothing, and keeps the threshold already stored', () => {
    writeModelThreshold(calibrated('test-embed', 8, 0.62));
    const before = readFileSync(thresholdStorePath(), 'utf8');

    expect(() => writeModelThreshold(failed('test-embed', 8))).toThrow(CalibrationStoreError);
    expect(readFileSync(thresholdStorePath(), 'utf8')).toBe(before);
    expect(readModelThreshold('test-embed', 8)).toBe(0.62);
  });

  it('refuses a failed calibration for a model with no stored threshold, and creates no file', () => {
    expect(() => writeModelThreshold(failed('test-embed', 8))).toThrow(CalibrationStoreError);
    expect(existsSync(thresholdStorePath())).toBe(false);
  });

  it('gives no threshold for a damaged file, and does not overwrite it', () => {
    mkdirSync(dirname(thresholdStorePath()), { recursive: true });
    writeFileSync(thresholdStorePath(), '{"schemaVersion": 1, "models": [');

    expect(readModelThreshold('test-embed', 8)).toBeNull();
    expect(() => writeModelThreshold(calibrated('test-embed', 8))).toThrow(CalibrationStoreError);
    expect(readFileSync(thresholdStorePath(), 'utf8')).toBe('{"schemaVersion": 1, "models": [');
  });

  it('refuses a file with two records for one model as damaged', () => {
    const record = { model: 'test-embed', dimension: 8, threshold: 0.5, similarMin: 1, dissimilarMax: 0, pairsVersion: CALIBRATION_PAIRS.version, calibratedAt: '2026-12-31T00:00:00.000Z' };
    mkdirSync(dirname(thresholdStorePath()), { recursive: true });
    writeFileSync(thresholdStorePath(), JSON.stringify({ schemaVersion: 1, models: [record, { ...record, threshold: 0.9 }] }));

    expect(readModelThreshold('test-embed', 8)).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('stores the file with mode 0600', () => {
    writeModelThreshold(calibrated('test-embed', 8));

    expect(readFileSync(thresholdStorePath(), 'utf8')).toContain('"test-embed"');
    expect(statSync(thresholdStorePath()).mode & 0o777).toBe(0o600);
  });
});

describe('store documents of the wrong shape', () => {
  // A record the store reads as valid; each row changes one part of the document it is in.
  function record(changes: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      model: 'test-embed',
      dimension: 8,
      threshold: 0.5,
      similarMin: 1,
      dissimilarMax: 0,
      pairsVersion: CALIBRATION_PAIRS.version,
      calibratedAt: '2026-12-31T00:00:00.000Z',
      ...changes,
    };
  }

  const BROKEN_STORES: Array<[string, () => unknown]> = [
    ['a wrong schemaVersion', () => ({ schemaVersion: 2, models: [record()] })],
    ['no models list', () => ({ schemaVersion: 1 })],
    ['a models object instead of a list', () => ({ schemaVersion: 1, models: { 'test-embed': record() } })],
    ['a list instead of the document', () => [record()]],
    ['an empty model name', () => ({ schemaVersion: 1, models: [record({ model: '' })] })],
    ['an empty pairs version', () => ({ schemaVersion: 1, models: [record({ pairsVersion: '' })] })],
    ['an empty calibration time', () => ({ schemaVersion: 1, models: [record({ calibratedAt: '' })] })],
    ['a dimension of 0', () => ({ schemaVersion: 1, models: [record({ dimension: 0 })] })],
    ['a fractional dimension', () => ({ schemaVersion: 1, models: [record({ dimension: 1.5 })] })],
    ['a threshold given as text', () => ({ schemaVersion: 1, models: [record({ threshold: '0.5' })] })],
    ['no similar score', () => ({ schemaVersion: 1, models: [record({ similarMin: undefined })] })],
    ['a dissimilar score of null', () => ({ schemaVersion: 1, models: [record({ dissimilarMax: null })] })],
  ];

  it.each(BROKEN_STORES)('gives no threshold for a store with %s, and does not overwrite it', (_label, build) => {
    const path = thresholdStorePath();
    mkdirSync(dirname(path), { recursive: true });
    const damaged = JSON.stringify(build());
    writeFileSync(path, damaged);

    expect(readModelThreshold('test-embed', 8)).toBeNull();
    expect(() => writeModelThreshold(calibrated('test-embed', 8))).toThrow(CalibrationStoreError);
    expect(readFileSync(path)).toEqual(Buffer.from(damaged));
  });

  it('reads a store and its records with unknown keys', () => {
    const path = thresholdStorePath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, note: 'kept', models: [record({ note: 'kept' })] }));

    expect(readModelThreshold('test-embed', 8)).toBe(0.5);
  });
});
