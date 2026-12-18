import { describe, expect, it } from 'vitest';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', 'pr-program');
const GH_FIELDS = 'number,title,state,isDraft,baseRefName,headRefOid,reviewDecision,statusCheckRollup,updatedAt,url';
const REPO = 'octo/app';
const NOW = new Date('2026-12-18T10:00:00Z');

async function load(file: string): Promise<any> {
  return import(pathToFileURL(join(SKILL_DIR, 'scripts', file)).href);
}

function ghRow(number: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number,
    title: `change ${number}`,
    state: 'OPEN',
    isDraft: false,
    baseRefName: 'main',
    headRefOid: 'a'.repeat(40),
    reviewDecision: 'APPROVED',
    statusCheckRollup: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    updatedAt: '2026-12-17T10:00:00Z',
    url: `https://github.com/${REPO}/pull/${number}`,
    ...overrides,
  };
}

function fakeGh(rowsByRepo: Record<string, unknown[]>) {
  const calls: string[][] = [];
  const run = async (argv: string[]): Promise<string> => {
    calls.push(argv);
    return JSON.stringify(rowsByRepo[argv[argv.indexOf('--repo') + 1]] ?? []);
  };
  return { run, calls };
}

describe('pr-program collect-snapshot', () => {
  it('runs gh pr list per repo with the documented fields and normalizes each row', async () => {
    const { collect } = await load('collect-snapshot.mjs');
    const gh = fakeGh({ [REPO]: [ghRow(7)] });

    const snapshot = await collect({ run: gh.run, repos: [REPO], now: NOW });

    expect(gh.calls).toEqual([['pr', 'list', '--repo', REPO, '--state', 'all', '--limit', '200', '--json', GH_FIELDS]]);
    expect(snapshot.rows).toEqual([
      {
        ref: `${REPO}#7`,
        repo: REPO,
        number: 7,
        url: `https://github.com/${REPO}/pull/7`,
        title: 'change 7',
        state: 'open',
        draft: false,
        target_branch: 'main',
        head_sha: 'a'.repeat(40),
        updated_at: '2026-12-17T10:00:00Z',
        checks: 'passed',
        review: 'approved',
        priority: 'unclassified',
      },
    ]);
    expect(snapshot.generated_at).toBe(NOW.toISOString());
  });

  it('maps merged state, failing checks, pending checks, and review decisions', async () => {
    const { collect } = await load('collect-snapshot.mjs');
    const gh = fakeGh({
      [REPO]: [
        ghRow(8, { state: 'MERGED', reviewDecision: '' }),
        ghRow(9, {
          statusCheckRollup: [
            { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' },
            { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
          ],
        }),
        ghRow(10, {
          reviewDecision: 'REVIEW_REQUIRED',
          statusCheckRollup: [{ __typename: 'StatusContext', state: 'PENDING' }],
        }),
      ],
    });

    const snapshot = await collect({ run: gh.run, repos: [REPO], states: ['open', 'merged'], now: NOW });
    const byNumber = Object.fromEntries(snapshot.rows.map((row: any) => [row.number, row]));

    expect(byNumber[8]).toMatchObject({ state: 'merged', review: 'unknown' });
    expect(byNumber[9]).toMatchObject({ checks: 'failed' });
    expect(byNumber[10]).toMatchObject({ checks: 'pending', review: 'pending' });
  });

  it('marks a repo incomplete only when gh returns as many rows as the limit', async () => {
    const { collect } = await load('collect-snapshot.mjs');
    const full = Array.from({ length: 200 }, (_, index) => ghRow(index + 1));
    const short = full.slice(0, 199);

    const atLimit = await collect({ run: fakeGh({ [REPO]: full }).run, repos: [REPO], limit: 200, now: NOW });
    const belowLimit = await collect({ run: fakeGh({ [REPO]: short }).run, repos: [REPO], limit: 200, now: NOW });

    expect(atLimit.result_completeness.complete).toBe(false);
    expect(belowLimit.result_completeness.complete).toBe(true);
  });

  it('takes priority from the caller map and leaves other changes unclassified', async () => {
    const { collect } = await load('collect-snapshot.mjs');
    const gh = fakeGh({ [REPO]: [ghRow(7), ghRow(8)] });

    const snapshot = await collect({
      run: gh.run,
      repos: [REPO],
      priorities: { [`${REPO}#7`]: 'P0', [`${REPO}#8`]: 'P9' },
      now: NOW,
    });

    expect(snapshot.rows.map((row: any) => [row.number, row.priority])).toEqual([
      [7, 'P0'],
      [8, 'unclassified'],
    ]);
  });

  it('filters rows by state and by updated time after the completeness count', async () => {
    const { collect } = await load('collect-snapshot.mjs');
    const gh = fakeGh({
      [REPO]: [
        ghRow(7),
        ghRow(8, { state: 'MERGED' }),
        ghRow(9, { updatedAt: '2026-11-01T00:00:00Z' }),
      ],
    });

    const snapshot = await collect({
      run: gh.run,
      repos: [REPO],
      states: ['open'],
      since: '2026-12-01T00:00:00Z',
      limit: 200,
      now: NOW,
    });

    expect(snapshot.rows.map((row: any) => row.number)).toEqual([7]);
    expect(snapshot.result_completeness.complete).toBe(true);
    expect(snapshot.result_completeness.per_repo).toEqual([{ repo: REPO, fetched: 3, complete: true }]);
  });

  it('rejects an invalid repository name before calling gh', async () => {
    const { collect } = await load('collect-snapshot.mjs');
    const gh = fakeGh({});

    await expect(collect({ run: gh.run, repos: ['not a repo'], now: NOW })).rejects.toThrow('invalid repository');
    expect(gh.calls).toEqual([]);
  });
});
