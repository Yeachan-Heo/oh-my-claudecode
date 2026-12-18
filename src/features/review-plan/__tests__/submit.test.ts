/**
 * `submitReview`: publishes a saved review and dismisses the account's own superseded CHANGES_REQUESTED reviews.
 * Every gh call goes to an in-memory fake; no network and no real gh runs.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { submitReview, type GhResult, type GhRunner, type SubmitOptions, type SubmitResult } from '../submit.js';

const REPO = 'o/r';
const PR = 7;
const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const NEW_REVIEW_ID = 6;
const BOT = 'omc-bot';

const ledger = (round: number, head: string): string => `<!-- omc-review-ledger {"round":${round},"head":"${head}"} -->`;

interface Call {
  args: string[];
  input: string | undefined;
}

interface Hub {
  reviews: unknown[];
  threads: unknown[];
  postStatus: number;
  dismissStatus: number;
}

function reply(status: number, stdout: string, stderr = ''): GhResult {
  return { status, stdout, stderr };
}

/** A fake gh that answers the calls of submitReview from the hub and records every call. */
function fakeGh(hub: Hub, calls: Call[]): GhRunner {
  return (args, input) => {
    calls.push({ args, input });
    const key = args.join(' ');
    if (key === `api repos/${REPO}/pulls/${PR}`) return reply(0, JSON.stringify({ head: { sha: HEAD } }));
    if (key === 'api user') return reply(0, JSON.stringify({ login: BOT }));
    if (key === `api repos/${REPO}/pulls/${PR}/reviews?per_page=100&page=1`) return reply(0, JSON.stringify(hub.reviews));
    if (key.startsWith('api graphql ')) {
      const reviewThreads = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: hub.threads };
      return reply(0, JSON.stringify({ data: { repository: { pullRequest: { reviewThreads } } } }));
    }
    if (key === `api --method POST repos/${REPO}/pulls/${PR}/reviews --input -`) {
      return hub.postStatus === 0 ? reply(0, JSON.stringify({ id: NEW_REVIEW_ID })) : reply(1, '', 'HTTP 422: Unprocessable');
    }
    if (key.startsWith(`api --method PUT repos/${REPO}/pulls/${PR}/reviews/`)) {
      return hub.dismissStatus === 0 ? reply(0, '{}') : reply(1, '', 'HTTP 403: Resource not accessible');
    }
    throw new Error(`unexpected gh call: ${key}`);
  };
}

const review = (id: number, state: string, login: string, body: string) => ({ id, state, body, user: { login } });

const R1 = review(1, 'CHANGES_REQUESTED', 'OMC-Bot', `Blocking finding in src/a.ts.\n\n${ledger(1, OTHER_HEAD)}`);
const R2 = review(2, 'CHANGES_REQUESTED', BOT, 'Older blocking review without a marker.');
const R3 = review(3, 'CHANGES_REQUESTED', 'alice', `Human review.\n\n${ledger(1, OTHER_HEAD)}`);
const R4 = review(5, 'COMMENTED', BOT, `Own comment.\n\n${ledger(1, OTHER_HEAD)}`);

const hubWith = (overrides: Partial<Hub> = {}): Hub => ({
  reviews: [R1, R2, R3, R4],
  threads: [],
  postStatus: 0,
  dismissStatus: 0,
  ...overrides,
});

const ownOpenThread = { isResolved: false, comments: { nodes: [{ author: { login: BOT } }] } };
const ownResolvedThread = { isResolved: true, comments: { nodes: [{ author: { login: BOT } }] } };
const humanOpenThread = { isResolved: false, comments: { nodes: [{ author: { login: 'alice' } }] } };

interface RunInput {
  hub?: Hub;
  verdict?: 'COMMENT' | 'REQUEST CHANGES';
  planHead?: string;
  uncovered?: string[];
  round?: number;
  dryRun?: boolean;
}

interface Run {
  result: SubmitResult;
  calls: Call[];
  warnings: string[];
}

let dir: string;
let reportFile: string;
let artifactFile: string;
let planFile: string;

async function writeFixtures(verdict: 'COMMENT' | 'REQUEST CHANGES', planHead: string, uncovered: string[]): Promise<void> {
  reportFile = join(dir, 'report.md');
  artifactFile = join(dir, 'sess-1.json');
  planFile = join(dir, 'plan.json');
  await writeFile(reportFile, '## Review\n\nOne finding below.\n');
  const finding =
    verdict === 'COMMENT'
      ? { severity: 'LOW', file: 'src/a.ts', summary: 'Naming', shortSummary: 'Naming', failureScenario: 'Confusing name' }
      : {
          severity: 'HIGH',
          confidence: 'HIGH',
          file: 'src/a.ts',
          summary: 'Crash',
          shortSummary: 'Crash',
          failureScenario: 'Crash on empty input',
        };
  await writeFile(
    artifactFile,
    JSON.stringify({
      schemaVersion: 1,
      reviewId: 'sess-1',
      updatedAt: '2026-12-18T00:00:00.000Z',
      verdict,
      openQuestions: [],
      findings: [finding],
      reportPath: reportFile,
    }),
  );
  await writeFile(
    planFile,
    JSON.stringify({ head: planHead, units: [], excluded: [], uncovered, wrapperSignal: false }),
  );
}

async function run(input: RunInput = {}): Promise<Run> {
  await writeFixtures(input.verdict ?? 'COMMENT', input.planHead ?? HEAD, input.uncovered ?? []);
  const calls: Call[] = [];
  const warnings: string[] = [];
  const options: SubmitOptions = {
    repo: REPO,
    pr: PR,
    artifactFile,
    planFile,
    round: input.round ?? 2,
    dryRun: input.dryRun ?? false,
    gh: fakeGh(input.hub ?? hubWith(), calls),
    warn: (message) => warnings.push(message),
  };
  const result = submitReview(options);
  return { result, calls, warnings };
}

const callsMatching = (calls: Call[], fragment: string): Call[] => calls.filter((call) => call.args.join(' ').includes(fragment));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'omc-review-submit-'));
  process.env.OMC_ENABLE_REVIEW_SUBMIT = '1';
});

afterEach(async () => {
  delete process.env.OMC_ENABLE_REVIEW_SUBMIT;
  await rm(dir, { recursive: true, force: true });
});

describe('omc review submit', () => {
  it('posts a COMMENT with the ledger marker and dismisses only the own earlier CHANGES_REQUESTED review that has a marker', async () => {
    const { result, calls, warnings } = await run({ hub: hubWith({ threads: [ownResolvedThread, humanOpenThread] }) });

    expect(result).toMatchObject({
      posted: true,
      dryRun: false,
      event: 'COMMENT',
      coverage: 'proven',
      reviewId: NEW_REVIEW_ID,
      staleReviewsDismissed: 1,
      staleReviewDismissalFailures: 0,
    });
    expect(warnings).toEqual([]);

    const [post] = callsMatching(calls, '--method POST');
    const posted = JSON.parse(post.input ?? '{}');
    expect(posted).toMatchObject({ commit_id: HEAD, event: 'COMMENT' });
    expect(posted.body).toContain('One finding below.');
    expect(posted.body.endsWith(`\n\n${ledger(2, HEAD)}`)).toBe(true);

    const dismissals = callsMatching(calls, '--method PUT');
    expect(dismissals).toHaveLength(1);
    expect(dismissals[0].args.join(' ')).toBe(`api --method PUT repos/${REPO}/pulls/${PR}/reviews/1/dismissals --input -`);
    expect(JSON.parse(dismissals[0].input ?? '{}')).toEqual({
      message: `Superseded by round 2 review at ${HEAD.slice(0, 7)}: 0 blocking findings remain.`,
    });
  });

  it('posts a REQUEST_CHANGES review and dismisses nothing', async () => {
    const { result, calls } = await run({ verdict: 'REQUEST CHANGES' });

    expect(result).toMatchObject({ posted: true, event: 'REQUEST_CHANGES', staleReviewsDismissed: 0 });
    expect(callsMatching(calls, '--method POST')[0].input).toContain('"event":"REQUEST_CHANGES"');
    expect(callsMatching(calls, '--method PUT')).toHaveLength(0);
  });

  it('dismisses nothing and reports unproven coverage when the plan is for another head', async () => {
    const { result, calls } = await run({ planHead: OTHER_HEAD });

    expect(result).toMatchObject({ posted: true, coverage: 'unproven', staleReviewsDismissed: 0 });
    expect(callsMatching(calls, '--method PUT')).toHaveLength(0);
  });

  it('dismisses nothing and reports unproven coverage when the plan leaves files uncovered', async () => {
    const { result, calls } = await run({ uncovered: ['src/lost.ts'] });

    expect(result).toMatchObject({ posted: true, coverage: 'unproven', staleReviewsDismissed: 0 });
    expect(callsMatching(calls, '--method PUT')).toHaveLength(0);
  });

  it('dismisses nothing while the account has one own open thread', async () => {
    const { result, calls } = await run({ hub: hubWith({ threads: [ownOpenThread] }) });

    expect(result).toMatchObject({ posted: true, staleReviewsDismissed: 0, staleReviewDismissalFailures: 0 });
    expect(callsMatching(calls, '--method PUT')).toHaveLength(0);
  });

  it('keeps the posted review and counts the failure when a dismissal is refused', async () => {
    const { result, warnings } = await run({ hub: hubWith({ dismissStatus: 1, threads: [] }) });

    expect(result).toMatchObject({
      posted: true,
      reviewId: NEW_REVIEW_ID,
      staleReviewsDismissed: 0,
      staleReviewDismissalFailures: 1,
    });
    expect(warnings.join('\n')).toContain('403');
  });

  it('writes nothing in dry-run and lists the dismissals it would make', async () => {
    const { result, calls } = await run({ dryRun: true });

    expect(result).toMatchObject({ posted: false, dryRun: true, event: 'COMMENT', plannedDismissals: [1] });
    expect(result.reviewId).toBeUndefined();
    expect(callsMatching(calls, '--method POST')).toHaveLength(0);
    expect(callsMatching(calls, '--method PUT')).toHaveLength(0);
  });

  it('keeps a candidate whose marker round is not below the current round', async () => {
    const { result, calls } = await run({ round: 1, dryRun: true });

    expect(result.plannedDismissals).toEqual([]);
    expect(callsMatching(calls, '--method PUT')).toHaveLength(0);
  });

  it('fails the posting when the review POST is refused, and dismisses nothing', async () => {
    await expect(run({ hub: hubWith({ postStatus: 1 }) })).rejects.toThrow(/422/);
  });

  it('refuses without OMC_ENABLE_REVIEW_SUBMIT=1 and calls no gh', async () => {
    delete process.env.OMC_ENABLE_REVIEW_SUBMIT;
    const calls: Call[] = [];
    await writeFixtures('COMMENT', HEAD, []);
    const options: SubmitOptions = {
      repo: REPO,
      pr: PR,
      artifactFile,
      planFile,
      round: 2,
      dryRun: false,
      gh: fakeGh(hubWith(), calls),
      warn: () => undefined,
    };

    expect(() => submitReview(options)).toThrow(/OMC_ENABLE_REVIEW_SUBMIT/);
    expect(calls).toHaveLength(0);
  });
});
