import { describe, expect, it } from 'vitest';
import { FEATURE_NAMES, type LogisticModel } from '../calibrate.js';
import { dupcheck } from '../dupcheck.js';
import { GhError, type GhRunner } from '../gh.js';

const ISSUES = [
  {
    number: 1,
    title: 'Login page shows blank screen',
    body: 'Steps to reproduce: open the login page.',
    state: 'OPEN',
    labels: [{ name: 'ui' }],
    url: 'https://github.com/o/r/issues/1',
  },
  {
    number: 2,
    title: 'Upload fails with ECONNRESET on large files',
    body: 'Crash in src/upload/client.py:10 when the file is large. Error ECONNRESET.',
    state: 'OPEN',
    labels: [{ name: 'bug' }],
    url: 'https://github.com/o/r/issues/2',
  },
  {
    number: 3,
    title: 'Settings font size too small',
    body: 'Text is tiny on the settings screen.',
    state: 'OPEN',
    labels: [],
    url: 'https://github.com/o/r/issues/3',
  },
  {
    number: 4,
    title: 'Export CSV misses header row',
    body: 'The export in src/export/csv.py:5 drops the first line.',
    state: 'OPEN',
    labels: [],
    url: 'https://github.com/o/r/issues/4',
  },
  {
    number: 5,
    title: 'Dark mode toggle does nothing',
    body: 'Clicking the toggle is ignored.',
    state: 'OPEN',
    labels: [],
    url: 'https://github.com/o/r/issues/5',
  },
];

/** A fake gh: the five issues for any issue list, the given pull requests for pr list, and no other calls. */
function fakeGh(pulls: unknown[] = []): GhRunner {
  return async (args) => {
    if (args[0] === 'repo') return 'o/r\n';
    if (args[0] === 'issue' && args[1] === 'list') return JSON.stringify(ISSUES);
    if (args[0] === 'pr' && args[1] === 'list') return JSON.stringify(pulls);
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  };
}

const UPLOAD_TITLE = 'Upload fails with ECONNRESET on large files';

describe('omc tracker dupcheck verdicts', () => {
  it('reports a duplicate of #2 for the same title and a shared frame, without calibration', async () => {
    const result = await dupcheck(
      { title: UPLOAD_TITLE, body: 'Crash in src/upload/client.py:10 on big files.', frames: [] },
      { run: fakeGh() },
    );

    expect(result.verdict).toBe('duplicate_of');
    expect(result.epistemic).toBe('uncalibrated');
    expect(result.items[0]).toMatchObject({ kind: 'issue', number: 2, url: 'https://github.com/o/r/issues/2' });
  });

  it('reports none for a draft that shares no words with any issue', async () => {
    const result = await dupcheck(
      { title: 'Quarterly invoices total is wrong', body: 'Rounding bug on totals', frames: [] },
      { run: fakeGh() },
    );

    expect(result).toEqual({ verdict: 'none', epistemic: 'uncalibrated', items: [] });
  });

  it('caps the verdict at related when the title is only partly shared', async () => {
    const result = await dupcheck(
      { title: 'Upload crashes', body: 'Crash in src/upload/client.py:10 on big files.', frames: [] },
      { run: fakeGh() },
    );

    expect(result.verdict).toBe('related');
    expect(result.epistemic).toBe('uncalibrated');
    expect(result.items[0].number).toBe(2);
  });

  it('reports fix_in_flight when an open pull request closes the duplicate', async () => {
    const pulls = [{ number: 9, title: 'Retry uploads', body: 'Fixes #2', url: 'https://github.com/o/r/pull/9' }];

    const result = await dupcheck(
      { title: UPLOAD_TITLE, body: 'Crash in src/upload/client.py:10 on big files.', frames: [] },
      { run: fakeGh(pulls) },
    );

    expect(result.verdict).toBe('fix_in_flight');
    expect(result.items[0]).toMatchObject({ kind: 'pr', number: 9, reasons: ['closes #2'] });
  });

  it('never reports none when gh failed: the verdict is unknown and the state degraded', async () => {
    const failing: GhRunner = async (args) => {
      if (args[0] === 'repo') return 'o/r\n';
      throw new GhError('gh issue list failed: rate limited');
    };

    const result = await dupcheck({ title: UPLOAD_TITLE, body: '', frames: [] }, { run: failing });

    expect(result.verdict).toBe('unknown');
    expect(result.epistemic).toBe('degraded');
    expect(result.warning).toContain('rate limited');
  });

  it('uses the calibrated probability when a model is given', async () => {
    const model: LogisticModel = {
      features: [...FEATURE_NAMES],
      weights: FEATURE_NAMES.map(() => 0),
      bias: 10,
      samples: 0,
      trainedAt: '2026-12-18T00:00:00.000Z',
    };

    const result = await dupcheck({ title: UPLOAD_TITLE, body: '', frames: [] }, { run: fakeGh(), model });

    expect(result.verdict).toBe('duplicate_of');
    expect(result.epistemic).toBe('calibrated');
    expect(result.items[0].confidence).toBeGreaterThan(0.99);
  });
});
