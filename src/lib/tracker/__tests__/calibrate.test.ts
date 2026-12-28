import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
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
import type { GhRunner, IssueRecord } from '../gh.js';
import { featureVector, scoreIssues } from '../score.js';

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

/** Answers the repository, the issue lists (with their label filter) and the comments of the given issues. */
function repoWith(issues: FakeIssue[], comments: Record<number, string[]> = {}): GhRunner {
  return async (args) => {
    if (args[0] === 'repo') return JSON.stringify({ nameWithOwner: 'o/r', url: 'https://github.com/o/r' });
    if (args[0] === 'issue' && args[1] === 'list') {
      const labelAt = args.indexOf('--label');
      const label = labelAt >= 0 ? args[labelAt + 1] : undefined;
      const selected = issues.filter((issue) => label === undefined || issue.labels.some((item) => item.name === label));
      return JSON.stringify(selected.map((issue) => ({ ...issue, state: 'OPEN', url: `https://github.com/o/r/issues/${issue.number}` })));
    }
    if (args[0] === 'issue' && args[1] === 'view' && args[args.length - 1] === 'comments') {
      const bodies = comments[Number(args[2])] ?? [];
      return JSON.stringify({ comments: bodies.map((body) => ({ body })) });
    }
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  };
}

/** Ten originals, numbers 1 to 10, each in its own module. */
function originals(): FakeIssue[] {
  const issues: FakeIssue[] = [];
  for (let k = 1; k <= 10; k++) {
    issues.push({ number: k, title: `Crash in module ${k} on load`, body: `src/mod${k}/x.py:${k}`, labels: [] });
  }
  return issues;
}

/** The originals plus duplicates (numbers 11 onwards), each reading `Duplicate of #k` for original k. */
function duplicateRepo(duplicateCount: number): FakeIssue[] {
  const issues = originals();
  for (let k = 1; k <= duplicateCount; k++) {
    issues.push({
      number: 10 + k,
      title: `Crash in module ${k} on load again`,
      body: `Duplicate of #${k}. Path src/mod${k}/x.py:${k}`,
      labels: [{ name: 'duplicate' }],
    });
  }
  return issues;
}

describe('tracker calibration', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-tracker-calibrate-'));
    // A git worktree root: the model path follows the worktree root of the directory it is run from.
    execFileSync('git', ['init', '-q'], { cwd: dir });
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

  it('keeps the model at the worktree root when calibrating from a subdirectory', () => {
    const sub = join(dir, 'src', 'deep');
    mkdirSync(sub, { recursive: true });

    expect(fitPath(sub)).toBe(fitPath(dir));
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

  it('takes the original only from "duplicate of", in the body or in a comment', async () => {
    // #21 names #5 only as "related to" and "step", which is not an original; a reading of any #N would count it.
    // #22 and #23 name their originals (#3, #4) only in a comment. Ten body pairs plus two comment pairs make twelve.
    const issues = [
      ...duplicateRepo(10),
      { number: 21, title: 'Crash in module 5 on load', body: 'Related to #5 and step #1.', labels: [{ name: 'duplicate' }] },
      { number: 22, title: 'Crash again', body: 'Crash again on load.', labels: [{ name: 'duplicate' }] },
      { number: 23, title: 'Crash once more', body: 'Crash once more on load.', labels: [{ name: 'duplicate' }] },
    ];

    const data = await collectSamples(repoWith(issues, { 22: ['Duplicate of #3'], 23: ['Duplicate of #4'] }));

    expect(data.duplicatePairs).toBe(12);
  });

  it('pairs each duplicate with the highest-scored issue that is neither its original nor a duplicate of it', async () => {
    // The decoy has the draft's own title and path, so it is the hardest negative for #11 (original #1).
    const issues: FakeIssue[] = [
      ...duplicateRepo(10),
      { number: 23, title: 'Crash in module 1 on load again', body: 'Path src/mod1/x.py:1', labels: [] },
    ];

    const data = await collectSamples(repoWith(issues));

    const records: IssueRecord[] = issues.map((issue) => ({
      number: issue.number,
      title: issue.title,
      body: issue.body,
      state: 'OPEN',
      labels: issue.labels.map((label) => label.name),
      url: '',
    }));
    const draft = records.find((issue) => issue.number === 11);
    if (draft === undefined) throw new Error('fixture has no issue #11');
    const best = scoreIssues(
      { title: draft.title, body: draft.body, frames: [] },
      records.filter((issue) => issue.number !== 11),
      new Set(),
    ).find((item) => item.issue.number !== 1 && !item.issue.labels.includes('duplicate') && !/duplicate of #1\b/i.test(item.issue.body));
    if (best === undefined) throw new Error('fixture has no negative for #11');

    expect(data.samples[1]).toEqual({ x: featureVector(best), y: 0 });
  });

  it('never takes another duplicate of the same original as the negative', async () => {
    // #21 is a second duplicate of #1 with the title of #11, and #22 names #1 without the label. Both score highest for
    // #11, so the negative of #11 must be neither of them.
    const issues: FakeIssue[] = [
      ...duplicateRepo(10),
      { number: 21, title: 'Crash in module 1 on load again', body: 'Duplicate of #1. Path src/mod1/x.py:1', labels: [{ name: 'duplicate' }] },
      { number: 22, title: 'Crash in module 1 on load again', body: 'Duplicate of #1. Path src/mod1/x.py:1', labels: [] },
    ];

    const data = await collectSamples(repoWith(issues));

    const records: IssueRecord[] = issues.map((issue) => ({
      number: issue.number,
      title: issue.title,
      body: issue.body,
      state: 'OPEN',
      labels: issue.labels.map((label) => label.name),
      url: '',
    }));
    const draft = records.find((issue) => issue.number === 11);
    if (draft === undefined) throw new Error('fixture has no issue #11');
    const best = scoreIssues(
      { title: draft.title, body: draft.body, frames: [] },
      records.filter((issue) => issue.number !== 11),
      new Set(),
    ).find((item) => item.issue.number !== 1 && !item.issue.labels.includes('duplicate') && !/duplicate of #1\b/i.test(item.issue.body));
    if (best === undefined) throw new Error('fixture has no negative for #11');

    expect(data.samples[1]).toEqual({ x: featureVector(best), y: 0 });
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
