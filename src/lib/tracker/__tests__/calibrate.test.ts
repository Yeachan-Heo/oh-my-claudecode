import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  FEATURE_NAMES,
  accuracy,
  calibrate,
  collectSamples,
  fitPath,
  loadModel,
  saveModel,
  trainModel,
  type Sample,
} from '../calibrate.js';
import type { GhRunner } from '../gh.js';

/** Twenty synthetic pairs: even indexes are duplicates (shared title words, shared frame, component), odd ones are not. */
function syntheticPairs(): Sample[] {
  const pairs: Sample[] = [];
  for (let i = 0; i < 20; i++) {
    if (i % 2 === 0) pairs.push({ x: [0.3 + 0.01 * i, 0.6 + 0.01 * i, 0.5, 1, 0, 0], y: 1 });
    else pairs.push({ x: [0.02, 0.05, 0, 0, 0, 0], y: 0 });
  }
  return pairs;
}

interface FakeIssue {
  number: number;
  title: string;
  body: string;
  labels: Array<{ name: string }>;
}

function repoWith(issues: FakeIssue[]): GhRunner {
  return async (args) => {
    if (args[0] === 'repo') return 'o/r\n';
    if (args[0] === 'issue' && args[1] === 'list') {
      const labelAt = args.indexOf('--label');
      const label = labelAt >= 0 ? args[labelAt + 1] : undefined;
      const selected = issues.filter((issue) => label === undefined || issue.labels.some((item) => item.name === label));
      return JSON.stringify(selected.map((issue) => ({ ...issue, state: 'OPEN', url: `https://github.com/o/r/issues/${issue.number}` })));
    }
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  };
}

/** Ten originals (1..10) and ten duplicates (11..20) that reference original k. */
function duplicateRepo(duplicateCount: number): FakeIssue[] {
  const issues: FakeIssue[] = [];
  for (let k = 1; k <= 10; k++) {
    issues.push({ number: k, title: `Crash in module ${k} on load`, body: `src/mod${k}/x.py:${k}`, labels: [] });
  }
  for (let k = 1; k <= duplicateCount; k++) {
    issues.push({
      number: 10 + k,
      title: `Crash in module ${k} on load again`,
      body: `Same as #${k}. Path src/mod${k}/x.py:${k}`,
      labels: [{ name: 'duplicate' }],
    });
  }
  return issues;
}

describe('tracker calibration', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-tracker-calibrate-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reaches at least 0.9 accuracy on the held-out pairs of a separable synthetic set', () => {
    const pairs = syntheticPairs();
    const train = pairs.slice(0, 14);
    const test = pairs.slice(14);

    const model = trainModel(train);

    expect(model.features).toEqual([...FEATURE_NAMES]);
    expect(accuracy(model, test)).toBeGreaterThanOrEqual(0.9);
  });

  it('stores the model in .omc/tracker/fit.json and reads it back', () => {
    const model = trainModel(syntheticPairs(), new Date('2026-12-18T00:00:00.000Z'));

    const file = saveModel(dir, model);

    expect(file).toBe(fitPath(dir));
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, 'utf8')).toContain('"features"');
    expect(loadModel(dir)).toEqual(model);
  });

  it('returns no model when none was stored, and refuses a model with other features', () => {
    expect(loadModel(dir)).toBeUndefined();

    mkdirSync(join(dir, '.omc', 'tracker'), { recursive: true });
    writeFileSync(fitPath(dir), JSON.stringify({ features: ['other'], weights: [1], bias: 0, samples: 1, trainedAt: '' }));

    expect(() => loadModel(dir)).toThrow('run omc tracker calibrate again');
  });

  it('builds one positive and one negative pair per duplicate-labelled issue', async () => {
    const data = await collectSamples(repoWith(duplicateRepo(10)));

    expect(data.duplicatePairs).toBe(10);
    expect(data.samples).toHaveLength(20);
    expect(data.samples.filter((sample) => sample.y === 1)).toHaveLength(10);
  });

  it('refuses to calibrate with fewer than ten usable duplicate pairs', async () => {
    await expect(collectSamples(repoWith(duplicateRepo(9)))).rejects.toThrow('at least 10 duplicate-labelled issues');
  });

  it('calibrates from the repository and writes the model under the working directory', async () => {
    const result = await calibrate(repoWith(duplicateRepo(10)), dir);

    expect(result.duplicatePairs).toBe(10);
    expect(result.file).toBe(fitPath(dir));
    expect(loadModel(dir)?.samples).toBe(20);
    expect(result.accuracy).toBeGreaterThanOrEqual(0);
  });
});
