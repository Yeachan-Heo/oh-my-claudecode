import { describe, expect, it } from 'vitest';
import { FEATURE_NAMES, type LogisticModel } from '../calibrate.js';
import { dupcheck } from '../dupcheck.js';
import { GhError, type GhRunner } from '../gh.js';
import { framePath } from '../score.js';

interface FakeIssue {
  number: number;
  title: string;
  body: string;
  state: string;
  labels: Array<{ name: string }>;
  url: string;
}

const ISSUES: FakeIssue[] = [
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

/** Reachable only through `gh issue view`: a referenced issue outside the search results. */
const VIEW_ONLY: FakeIssue = {
  number: 12,
  title: 'Upload fails with ECONNRESET for big files',
  body: 'Crash in src/upload/client.py:10 on big files.',
  state: 'OPEN',
  labels: [],
  url: 'https://github.com/o/r/issues/12',
};

/**
 * A fake gh. `--search` keeps the issues whose title and body contain every word of the query, as GitHub search does.
 * A list without `--search` returns the recent issues, here the first two. `issue view` answers for any issue.
 */
function fakeGh(options: { pulls?: unknown[]; issues?: FakeIssue[] } = {}): GhRunner {
  const issues = options.issues ?? ISSUES;
  return async (args) => {
    if (args[0] === 'repo') return JSON.stringify({ nameWithOwner: 'o/r', url: 'https://github.com/o/r' });
    if (args[0] === 'issue' && args[1] === 'list') {
      const at = args.indexOf('--search');
      if (at < 0) return JSON.stringify(issues.slice(0, 2));
      const words = args[at + 1].toLowerCase().split(' ');
      return JSON.stringify(
        issues.filter((issue) => {
          const text = `${issue.title}\n${issue.body}`.toLowerCase();
          return words.every((word) => text.includes(word));
        }),
      );
    }
    if (args[0] === 'issue' && args[1] === 'view') {
      const number = Number(args[2]);
      const issue = [...issues, VIEW_ONLY].find((item) => item.number === number);
      if (issue === undefined) throw new GhError(`gh issue view ${number} failed: not found`);
      return JSON.stringify(issue);
    }
    if (args[0] === 'pr' && args[1] === 'list') return JSON.stringify(options.pulls ?? []);
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  };
}

const UPLOAD_TITLE = 'Upload fails with ECONNRESET on large files';

describe('framePath', () => {
  it('reads the file of a Java frame, which has no directory', () => {
    expect(framePath('at com.acme.Upload.send(Upload.java:10)')).toBe('Upload.java');
  });

  it('reads the path of a file URL, with the scheme gone and %XX decoded', () => {
    expect(framePath('at run (file:///home/u/repo/src/x.ts:3:1)')).toBe('/home/u/repo/src/x.ts');
    expect(framePath('at run (file:///srv/%40scope/x.ts:3:1)')).toBe('/srv/@scope/x.ts');
  });
});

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
      { run: fakeGh({ pulls }) },
    );

    expect(result.verdict).toBe('fix_in_flight');
    expect(result.items[0]).toMatchObject({ kind: 'pr', number: 9, reasons: ['closes #2'] });
  });

  it('keeps related, and lists the pull request, when it closes a related issue and not the duplicate', async () => {
    // The draft shares its whole title with #3 but names no frame and no error code, so #3 is related, not a duplicate.
    const pulls = [{ number: 9, title: 'Settings sizes', body: 'Fixes #3', url: 'https://github.com/o/r/pull/9' }];

    const result = await dupcheck(
      { title: 'Settings font size too small', body: 'Text is tiny on the settings screen.', frames: [] },
      { run: fakeGh({ pulls }) },
    );

    expect(result.verdict).toBe('related');
    expect(result.items[0]).toMatchObject({ kind: 'pr', number: 9, reasons: ['closes #3'] });
  });

  it('never reports none when gh failed: the verdict is unknown and the state degraded', async () => {
    const failing: GhRunner = async (args) => {
      if (args[0] === 'repo') return JSON.stringify({ nameWithOwner: 'o/r', url: 'https://github.com/o/r' });
      throw new GhError('gh issue list failed: rate limited');
    };

    const result = await dupcheck({ title: UPLOAD_TITLE, body: '', frames: [] }, { run: failing });

    expect(result.verdict).toBe('unknown');
    expect(result.epistemic).toBe('degraded');
    expect(result.warning).toContain('rate limited');
  });

  it('finds a paraphrased duplicate through a shorter title query and its error code', async () => {
    // Every word of the full title query must appear in an issue, and "drops" is in none: the shorter query and the
    // error code query find #2 instead. Before the candidate queries the pool was empty and the verdict was none.
    const result = await dupcheck({ title: 'Large file upload drops with ECONNRESET', body: '', frames: [] }, { run: fakeGh() });

    expect(result.verdict).not.toBe('none');
    expect(result.items[0]).toMatchObject({ kind: 'issue', number: 2 });
  });

  it('finds an issue through the file name of a frame when the title shares no word', async () => {
    // "exports" is not in #4 (which says "export"), so only the frame file query "csv.py" finds it.
    const result = await dupcheck({ title: 'Exports lose the first line', body: '', frames: ['src/export/csv.py:5'] }, { run: fakeGh() });

    expect(result.verdict).toBe('related');
    expect(result.items[0]).toMatchObject({ kind: 'issue', number: 4 });
    expect(result.items[0].reasons).toContain('frame src/export/csv.py');
  });

  it('reports duplicate_of from a shared frame alone, without an error code', async () => {
    const result = await dupcheck(
      { title: 'Export CSV misses header row', body: 'Crash in src/export/csv.py:5 again.', frames: [] },
      { run: fakeGh() },
    );

    expect(result.verdict).toBe('duplicate_of');
    expect(result.items[0]).toMatchObject({ kind: 'issue', number: 4 });
    expect(result.items[0].reasons).toContain('frame src/export/csv.py');
  });

  it('reports duplicate_of from a frame given with --frames, without an error code or a frame in the body', async () => {
    // The frame reaches the scoring only through the frames input; the body names no file and the title has no error code.
    const result = await dupcheck(
      { title: 'Export CSV misses header row', body: '', frames: ['src/export/csv.py:5'] },
      { run: fakeGh() },
    );

    expect(result.verdict).toBe('duplicate_of');
    expect(result.items[0]).toMatchObject({ kind: 'issue', number: 4 });
    expect(result.items[0].reasons).toContain('frame src/export/csv.py');
  });

  it('does not count a sibling file as a frame hit', async () => {
    // "index.js" is inside "src/reindex.js" as text, but not as a path segment: no frame hit, so no duplicate.
    const issues: FakeIssue[] = [
      {
        number: 6,
        title: 'Export CSV misses header row',
        body: 'The export in src/reindex.js:5 drops the first line.',
        state: 'OPEN',
        labels: [],
        url: 'https://github.com/o/r/issues/6',
      },
    ];

    const result = await dupcheck(
      { title: 'Export CSV misses header row', body: '', frames: ['index.js:5'] },
      { run: fakeGh({ issues }) },
    );

    expect(result.verdict).not.toBe('duplicate_of');
    expect(result.items.flatMap((item) => item.reasons)).not.toContain('frame index.js');
  });

  it('reports the component and the version an issue shares with the draft', async () => {
    const issues: FakeIssue[] = [
      {
        number: 2,
        title: 'Upload fails on large files',
        body: 'Crash in the upload module on 2.3.1 only.',
        state: 'OPEN',
        labels: [{ name: 'upload' }],
        url: 'https://github.com/o/r/issues/2',
      },
    ];

    const result = await dupcheck(
      { title: 'Upload fails on big files', body: 'Still on 2.3.1', frames: [], component: 'upload' },
      { run: fakeGh({ issues }) },
    );

    const item = result.items.find((entry) => entry.number === 2);
    expect(item?.reasons).toEqual(expect.arrayContaining(['component', 'version']));
  });

  it('reads a referenced issue that the search did not return, through gh issue view', async () => {
    const result = await dupcheck({ title: UPLOAD_TITLE, body: 'Same as #12.', frames: [] }, { run: fakeGh() });

    const item = result.items.find((entry) => entry.number === 12);
    expect(result.warning).toBeUndefined();
    expect(item).toMatchObject({ kind: 'issue', title: VIEW_ONLY.title, url: VIEW_ONLY.url });
    expect(item?.reasons).toContain('referenced');
  });

  it('does not take the numbers of backtrace lines for issue references', async () => {
    // Before the fix #0 was fetched as a reference and failed, which put a warning in the result.
    const result = await dupcheck(
      { title: 'Crash on start', body: '#0  0x00007f in run ()\n#1  0x00007f in main ()', frames: [] },
      { run: fakeGh() },
    );

    expect(result.warning).toBeUndefined();
    expect(result.items.flatMap((item) => item.reasons)).not.toContain('referenced');
  });

  it('does not read the word ERROR as an error code', async () => {
    const issues: FakeIssue[] = [
      {
        number: 7,
        title: 'ERROR while saving settings',
        body: 'ERROR on save',
        state: 'OPEN',
        labels: [],
        url: 'https://github.com/o/r/issues/7',
      },
    ];

    const result = await dupcheck(
      { title: 'ERROR while saving settings', body: 'ERROR on save again', frames: [] },
      { run: fakeGh({ issues }) },
    );

    expect(result.verdict).not.toBe('duplicate_of');
    expect(result.items.flatMap((item) => item.reasons)).not.toContain('error code');
  });

  it('reports duplicate_of from a Java trace on both sides, where the file has no directory', async () => {
    // "Upload.java" has no directory, so only the frame lines of the draft body and of the issue body name it.
    const issues: FakeIssue[] = [
      {
        number: 13,
        title: 'NullPointerException while uploading',
        body: 'at com.acme.Upload.send(Upload.java:10)',
        state: 'OPEN',
        labels: [],
        url: 'https://github.com/o/r/issues/13',
      },
    ];

    const result = await dupcheck(
      { title: 'NullPointerException while uploading', body: 'at com.acme.Upload.send(Upload.java:10)', frames: [] },
      { run: fakeGh({ issues }) },
    );

    expect(result.verdict).toBe('duplicate_of');
    expect(result.items[0]).toMatchObject({ kind: 'issue', number: 13 });
    expect(result.items[0].reasons).toContain('frame Upload.java');
  });

  it('reports duplicate_of from a frame of an ES module written as a file URL', async () => {
    const issues: FakeIssue[] = [
      {
        number: 14,
        title: 'Worker crashes on start',
        body: 'Crash in src/x.ts:3 when the worker starts.',
        state: 'OPEN',
        labels: [],
        url: 'https://github.com/o/r/issues/14',
      },
    ];

    const result = await dupcheck(
      { title: 'Worker crashes on start', body: '', frames: ['at run (file:///home/u/repo/src/x.ts:3:1)'] },
      { run: fakeGh({ issues }) },
    );

    expect(result.verdict).toBe('duplicate_of');
    expect(result.items[0]).toMatchObject({ kind: 'issue', number: 14 });
    expect(result.items[0].reasons).toContain('frame /home/u/repo/src/x.ts');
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
