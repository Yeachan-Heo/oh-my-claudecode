/**
 * `submitReview`: publishes a saved review and dismisses the account's own superseded CHANGES_REQUESTED reviews.
 * Every gh call goes to an in-memory fake; no network and no real gh runs.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { submitReview, type GhResult, type GhRunner, type SubmitOptions, type SubmitResult } from '../submit.js';
import { recordRound } from '../../review-rounds/index.js';

const REPO = 'o/r';
const PR = 7;
const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const NEW_REVIEW_ID = 6;
const BOT = 'omc-bot';
const REPORT = '## Review\n\nOne finding below.';

const ledger = (round: number, head: string): string => `<!-- omc-review-ledger {"round":${round},"head":"${head}"} -->`;

interface Call {
  args: string[];
  input: string | undefined;
}

interface Hub {
  reviews: unknown[];
  /** Pages of reviews (per_page 100); when absent, `reviews` is the only page. */
  reviewPages?: unknown[][];
  threads: unknown[];
  /** Pages of review threads; the cursor of page n is `n`. When absent, `threads` is the only page. */
  threadPages?: Array<{ nodes: unknown[]; hasNextPage: boolean; endCursor: string | null }>;
  /** Files of the pull request; when absent, the pull request has the one file src/a.ts. */
  prFiles?: Array<{ filename: string; previous_filename?: string }>;
  /** The account read (GET /user) is refused, as with the token of a GitHub App installation. */
  userFails?: boolean;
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
    if (key === 'api user') {
      return hub.userFails
        ? reply(1, '', 'HTTP 403: Resource not accessible by integration')
        : reply(0, JSON.stringify({ login: BOT }));
    }
    const reviewsPath = `api repos/${REPO}/pulls/${PR}/reviews?per_page=100&page=`;
    if (key.startsWith(reviewsPath)) {
      const pages = hub.reviewPages ?? [hub.reviews];
      return reply(0, JSON.stringify(pages[Number(key.slice(reviewsPath.length)) - 1]));
    }
    if (key.startsWith('api graphql ')) {
      const cursor = args.find((arg) => arg.startsWith('cursor='));
      const pages = hub.threadPages ?? [{ nodes: hub.threads, hasNextPage: false, endCursor: null }];
      const page = pages[cursor === undefined ? 0 : Number(cursor.slice('cursor='.length))];
      const reviewThreads = { pageInfo: { hasNextPage: page.hasNextPage, endCursor: page.endCursor }, nodes: page.nodes };
      return reply(0, JSON.stringify({ data: { repository: { pullRequest: { reviewThreads } } } }));
    }
    const filesPath = `api repos/${REPO}/pulls/${PR}/files?per_page=100&page=`;
    if (key.startsWith(filesPath)) {
      const page = Number(key.slice(filesPath.length));
      return reply(0, JSON.stringify(page === 1 ? (hub.prFiles ?? [{ filename: 'src/a.ts' }]) : []));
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
  verdict?: 'APPROVE' | 'COMMENT' | 'REQUEST CHANGES';
  planHead?: string;
  uncovered?: string[];
  planFiles?: string[];
  excluded?: string[];
  round?: number;
  dryRun?: boolean;
  calls?: Call[];
  /** The head that the saved review names; null for a review that names none. */
  reviewHead?: string | null;
}

interface Run {
  result: SubmitResult;
  calls: Call[];
  warnings: string[];
}

let dir: string;
let home: string;
let savedHome: { HOME: string | undefined; USERPROFILE: string | undefined };
let reportFile: string;
let artifactFile: string;
let planFile: string;

async function writeFixtures(
  verdict: 'APPROVE' | 'COMMENT' | 'REQUEST CHANGES',
  planHead: string,
  uncovered: string[],
  planFiles: string[] = ['src/a.ts'],
  excluded: string[] = [],
  reviewHead: string | null = HEAD,
): Promise<void> {
  reportFile = join(dir, 'report.md');
  artifactFile = join(dir, 'sess-1.json');
  planFile = join(dir, 'plan.json');
  await writeFile(reportFile, '## Review\n\nOne finding below.\n');
  const finding =
    verdict === 'REQUEST CHANGES'
      ? {
          severity: 'HIGH',
          confidence: 'HIGH',
          file: 'src/a.ts',
          summary: 'Crash',
          shortSummary: 'Crash',
          failureScenario: 'Crash on empty input',
        }
      : { severity: 'LOW', file: 'src/a.ts', summary: 'Naming', shortSummary: 'Naming', failureScenario: 'Confusing name' };
  await writeFile(
    artifactFile,
    JSON.stringify({
      schemaVersion: 1,
      reviewId: 'sess-1',
      updatedAt: '2026-12-18T00:00:00.000Z',
      verdict,
      ...(reviewHead === null ? {} : { headSha: reviewHead }),
      openQuestions: [],
      findings: [finding],
      reportPath: reportFile,
    }),
  );
  const units = planFiles.length === 0 ? [] : [{ name: 'unit-1', files: planFiles, changedLines: 1 }];
  await writeFile(
    planFile,
    JSON.stringify({
      head: planHead,
      units,
      excluded: excluded.map((path) => ({ path, reason: 'lockfile' })),
      uncovered,
      wrapperSignal: false,
    }),
  );
}

async function run(input: RunInput = {}): Promise<Run> {
  await writeFixtures(
    input.verdict ?? 'COMMENT',
    input.planHead ?? HEAD,
    input.uncovered ?? [],
    input.planFiles,
    input.excluded,
    input.reviewHead === undefined ? HEAD : input.reviewHead,
  );
  const calls: Call[] = input.calls ?? [];
  const warnings: string[] = [];
  const options: SubmitOptions = {
    repo: REPO,
    pr: PR,
    artifactFile,
    planFile,
    cwd: dir,
    round: input.round,
    dryRun: input.dryRun ?? false,
    gh: fakeGh(input.hub ?? hubWith(), calls),
    warn: (message) => warnings.push(message),
  };
  const result = submitReview(options);
  return { result, calls, warnings };
}

const callsMatching = (calls: Call[], fragment: string): Call[] => calls.filter((call) => call.args.join(' ').includes(fragment));

/** A HIGH fails-closed new-surface finding: the critical floor defers it. */
const DEFERRED = {
  severity: 'HIGH',
  confidence: 'HIGH',
  direction: 'fails-closed',
  baseline: 'new-surface',
  file: 'src/a.ts',
  summary: 'Token is not checked',
  shortSummary: 'Token is not checked',
  failureScenario: 'A request without a token reaches the handler',
};

/** A HIGH finding with no axes: the critical floor publishes it. */
const PUBLISHED = {
  severity: 'HIGH',
  confidence: 'HIGH',
  file: 'src/a.ts',
  summary: 'Crash',
  shortSummary: 'Crash',
  failureScenario: 'Crash on empty input',
};

/** Saves a review with these findings, records its round at the critical floor and checks that the round defers and publishes. */
async function recordDeferredRound(findings: unknown[]): Promise<void> {
  process.env.OMC_REVIEW_ROUNDS = '1';
  await writeFixtures('REQUEST CHANGES', HEAD, []);
  const saved = JSON.parse(await readFile(artifactFile, 'utf8'));
  await writeFile(artifactFile, JSON.stringify({ ...saved, findings }));
  const round = recordRound({ pr: PR, artifactFile, srcLines: 10, floor: 'critical', cwd: dir });
  expect(round.deferred.length).toBeGreaterThan(0);
  expect(round.publish.length).toBeGreaterThan(0);
}

/** The options of a submission of the fixtures, with the fake gh of the default hub. */
function submitOptions({ dryRun = false, calls = [] }: { dryRun?: boolean; calls?: Call[] } = {}): SubmitOptions {
  return {
    repo: REPO,
    pr: PR,
    artifactFile,
    planFile,
    cwd: dir,
    dryRun,
    gh: fakeGh(hubWith(), calls),
    warn: () => undefined,
  };
}

beforeEach(async () => {
  dir = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-review-submit-')));
  // A project outside git keeps its review rounds under the home directory. Each test gets its own home, so no round carries over.
  home = join(dir, 'home');
  await mkdir(home);
  savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_ENABLE_REVIEW_SUBMIT = '1';
});

afterEach(async () => {
  delete process.env.OMC_ENABLE_REVIEW_SUBMIT;
  delete process.env.OMC_REVIEW_ROUNDS;
  if (savedHome.HOME === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome.HOME;
  if (savedHome.USERPROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedHome.USERPROFILE;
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

  it.each([false, true])('refuses a plan for another head before anything is posted (dry-run %s)', async (dryRun) => {
    const calls: Call[] = [];

    await expect(run({ planHead: OTHER_HEAD, dryRun, calls })).rejects.toThrow(/the plan is for/);
    expect(callsMatching(calls, '--method POST')).toHaveLength(0);
    expect(callsMatching(calls, '--method PUT')).toHaveLength(0);
  });

  it.each([false, true])('refuses a review that names another head, though the plan is for the head (dry-run %s)', async (dryRun) => {
    const calls: Call[] = [];

    await expect(run({ reviewHead: OTHER_HEAD, dryRun, calls })).rejects.toThrow(/repeat the review on the head/);
    expect(callsMatching(calls, '--method POST')).toHaveLength(0);
    expect(callsMatching(calls, '--method PUT')).toHaveLength(0);
  });

  it.each([false, true])('refuses a review that names no head before anything is posted (dry-run %s)', async (dryRun) => {
    const calls: Call[] = [];

    await expect(run({ reviewHead: null, dryRun, calls })).rejects.toThrow(/does not name its head/);
    expect(callsMatching(calls, '--method POST')).toHaveLength(0);
    expect(callsMatching(calls, '--method PUT')).toHaveLength(0);
  });

  it('publishes with a warning when the account cannot be read, and reuses and dismisses nothing', async () => {
    const posted = review(8, 'COMMENTED', BOT, `${REPORT}\n\n${ledger(2, HEAD)}`);
    const { result, calls, warnings } = await run({ hub: hubWith({ reviews: [R1, posted], userFails: true }) });

    expect(result).toMatchObject({ posted: true, reused: false, reviewId: NEW_REVIEW_ID, event: 'COMMENT', staleReviewsDismissed: 0 });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('403');
    expect(callsMatching(calls, '--method POST')).toHaveLength(1);
    expect(JSON.parse(callsMatching(calls, '--method POST')[0].input ?? '{}').body.endsWith(`\n\n${ledger(1, HEAD)}`)).toBe(true);
    expect(callsMatching(calls, `pulls/${PR}/reviews?`)).toHaveLength(0);
    expect(callsMatching(calls, '--method PUT')).toHaveLength(0);
  });

  it('dismisses nothing and reports unproven coverage when the plan has no units', async () => {
    const { result, calls } = await run({ planFiles: [] });

    expect(result).toMatchObject({ posted: true, coverage: 'unproven', staleReviewsDismissed: 0 });
    expect(callsMatching(calls, '--method PUT')).toHaveLength(0);
  });

  it('dismisses nothing when a file of the pull request is not in the plan', async () => {
    const hub = hubWith({ prFiles: [{ filename: 'src/a.ts' }, { filename: 'src/b.ts' }] });
    const { result, calls } = await run({ hub });

    expect(result).toMatchObject({ posted: true, coverage: 'unproven', staleReviewsDismissed: 0 });
    expect(callsMatching(calls, '--method PUT')).toHaveLength(0);
  });

  it('counts a file of the pull request that the plan excludes as covered', async () => {
    const hub = hubWith({ prFiles: [{ filename: 'src/a.ts' }, { filename: 'package-lock.json' }] });
    const { result } = await run({ hub, excluded: ['package-lock.json'] });

    expect(result).toMatchObject({ coverage: 'proven', staleReviewsDismissed: 1 });
  });

  it('needs both sides of a renamed file in the plan', async () => {
    const hub = hubWith({ prFiles: [{ filename: 'src/new.ts', previous_filename: 'src/a.ts' }] });
    const { result } = await run({ hub, planFiles: ['src/new.ts'] });

    expect(result).toMatchObject({ coverage: 'unproven', staleReviewsDismissed: 0 });
  });

  it('dismisses nothing and reports unproven coverage when the plan leaves files uncovered', async () => {
    const { result, calls } = await run({ uncovered: ['src/lost.ts'] });

    expect(result).toMatchObject({ posted: true, coverage: 'unproven', staleReviewsDismissed: 0 });
    expect(callsMatching(calls, '--method PUT')).toHaveLength(0);
  });

  it('dismisses nothing while the account has one own open thread', async () => {
    const { result, calls, warnings } = await run({ hub: hubWith({ threads: [ownOpenThread] }) });

    expect(result).toMatchObject({ posted: true, staleReviewsDismissed: 0, staleReviewDismissalFailures: 0 });
    expect(callsMatching(calls, '--method PUT')).toHaveLength(0);
    expect(warnings.join('\n')).toContain('open review thread');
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
    expect(result.bodyPreview).toEqual(['## Review', '', 'One finding below.']);
    expect(result.reviewId).toBeUndefined();
    expect(callsMatching(calls, '--method POST')).toHaveLength(0);
    expect(callsMatching(calls, '--method PUT')).toHaveLength(0);
  });

  it('keeps an own marked review whose id is above the new review id', async () => {
    const later = review(9, 'CHANGES_REQUESTED', BOT, `Blocking after the post.\n\n${ledger(1, OTHER_HEAD)}`);
    const { result, calls } = await run({ hub: hubWith({ reviews: [R1, later] }) });

    expect(result).toMatchObject({ posted: true, staleReviewsDismissed: 1 });
    expect(callsMatching(calls, '--method PUT').map((call) => call.args.join(' '))).toEqual([
      `api --method PUT repos/${REPO}/pulls/${PR}/reviews/1/dismissals --input -`,
    ]);
  });

  it('reads every page of reviews and dismisses a candidate that is on page 2', async () => {
    const page1 = Array.from({ length: 100 }, (_, index) => review(1000 + index, 'COMMENTED', 'alice', 'Comment.'));
    const { result, calls } = await run({ hub: hubWith({ reviews: [], reviewPages: [page1, [R1]] }) });

    expect(result).toMatchObject({ posted: true, staleReviewsDismissed: 1 });
    expect(callsMatching(calls, '--method PUT')).toHaveLength(1);
  });

  it('counts an own open thread that is on a later page of review threads', async () => {
    const hub = hubWith({
      threadPages: [
        { nodes: [], hasNextPage: true, endCursor: '1' },
        { nodes: [ownOpenThread], hasNextPage: false, endCursor: null },
      ],
    });
    const { result, calls } = await run({ hub });

    expect(result).toMatchObject({ posted: true, staleReviewsDismissed: 0, staleReviewDismissalFailures: 0 });
    expect(callsMatching(calls, 'cursor=1')).toHaveLength(1);
    expect(callsMatching(calls, '--method PUT')).toHaveLength(0);
  });

  it('reuses the review that the account already posted on this head and posts nothing', async () => {
    const posted = review(8, 'COMMENTED', BOT, `${REPORT}\n\n${ledger(2, HEAD)}`);
    const { result, calls } = await run({ hub: hubWith({ reviews: [R1, R2, R3, R4, posted] }) });

    expect(result).toMatchObject({ posted: false, reused: true, reviewId: 8, staleReviewsDismissed: 1 });
    expect(callsMatching(calls, '--method POST')).toHaveLength(0);
    expect(callsMatching(calls, '--method PUT')).toHaveLength(1);
  });

  it('reuses a REQUEST CHANGES review that is still the verdict on this head', async () => {
    const posted = review(8, 'CHANGES_REQUESTED', BOT, `${REPORT}\n\n${ledger(2, HEAD)}`);
    const { result, calls } = await run({ verdict: 'REQUEST CHANGES', hub: hubWith({ reviews: [posted] }) });

    expect(result).toMatchObject({ posted: false, reused: true, reviewId: 8, event: 'REQUEST_CHANGES' });
    expect(callsMatching(calls, '--method POST')).toHaveLength(0);
  });

  it('posts an APPROVE review when the posted REQUEST CHANGES review on this head has the same report', async () => {
    const posted = review(8, 'CHANGES_REQUESTED', BOT, `${REPORT}\n\n${ledger(2, HEAD)}`);
    const { result, calls } = await run({ verdict: 'APPROVE', hub: hubWith({ reviews: [posted] }) });

    expect(result).toMatchObject({ posted: true, reused: false, reviewId: NEW_REVIEW_ID, event: 'APPROVE' });
    expect(callsMatching(calls, '--method POST')).toHaveLength(1);
    expect(JSON.parse(callsMatching(calls, '--method POST')[0].input ?? '{}')).toMatchObject({ event: 'APPROVE' });
    expect(callsMatching(calls, '--method PUT')).toHaveLength(0);
  });

  it('does not reuse a pending draft with the same report', async () => {
    const draft = review(8, 'PENDING', BOT, `${REPORT}\n\n${ledger(2, HEAD)}`);
    const { result, calls } = await run({ hub: hubWith({ reviews: [R1, draft] }) });

    expect(result).toMatchObject({ posted: true, reused: false, reviewId: NEW_REVIEW_ID });
    expect(callsMatching(calls, '--method POST')).toHaveLength(1);
  });

  it('takes the round after the highest round of the own reviews when none is given', async () => {
    const earlier = review(4, 'COMMENTED', BOT, `Earlier review.\n\n${ledger(4, OTHER_HEAD)}`);
    const { calls } = await run({ hub: hubWith({ reviews: [R1, earlier] }) });
    const [post] = callsMatching(calls, '--method POST');

    expect(JSON.parse(post.input ?? '{}').body.endsWith(`\n\n${ledger(5, HEAD)}`)).toBe(true);
    expect(callsMatching(calls, '--method PUT')).toHaveLength(1);
  });

  it('takes the round of the reused review when no round is given', async () => {
    const posted = review(8, 'COMMENTED', BOT, `${REPORT}\n\n${ledger(2, HEAD)}`);
    const { result, calls } = await run({ hub: hubWith({ reviews: [R1, R2, R3, R4, posted] }) });

    expect(result).toMatchObject({ posted: false, reused: true, reviewId: 8 });
    expect(callsMatching(calls, '--method PUT').map((call) => JSON.parse(call.input ?? '{}'))).toEqual([
      { message: `Superseded by round 2 review at ${HEAD.slice(0, 7)}: 0 blocking findings remain.` },
    ]);
  });

  it('uses the round given on the command line', async () => {
    const { calls } = await run({ round: 4 });
    const [post] = callsMatching(calls, '--method POST');

    expect(JSON.parse(post.input ?? '{}').body.endsWith(`\n\n${ledger(4, HEAD)}`)).toBe(true);
  });

  it('posts an APPROVE review and dismisses nothing', async () => {
    const { result, calls } = await run({ verdict: 'APPROVE' });

    expect(result).toMatchObject({ posted: true, event: 'APPROVE', staleReviewsDismissed: 0 });
    expect(callsMatching(calls, '--method POST')[0].input).toContain('"event":"APPROVE"');
    expect(callsMatching(calls, '--method PUT')).toHaveLength(0);
  });

  it('refuses a report that lies outside the project and calls no gh', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'omc-review-outside-'));
    try {
      await writeFixtures('COMMENT', HEAD, []);
      const outsideReport = join(outside, 'token.md');
      await writeFile(outsideReport, 'not for a public review\n');
      const saved = JSON.parse(await readFile(artifactFile, 'utf8'));
      await writeFile(artifactFile, JSON.stringify({ ...saved, reportPath: outsideReport }));
      const calls: Call[] = [];
      const options: SubmitOptions = {
        repo: REPO,
        pr: PR,
        artifactFile,
        planFile,
        cwd: dir,
        round: 2,
        dryRun: false,
        gh: fakeGh(hubWith(), calls),
        warn: () => undefined,
      };

      expect(() => submitReview(options)).toThrow(/must lie under the project directory/);
      expect(calls).toHaveLength(0);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('keeps a candidate whose marker round is not below the current round', async () => {
    const { result, calls } = await run({ round: 1, dryRun: true });

    expect(result.plannedDismissals).toEqual([]);
    expect(callsMatching(calls, '--method PUT')).toHaveLength(0);
  });

  it('dismisses nothing when the saved review says REQUEST CHANGES and its blocking finding is deferred by round 1', async () => {
    process.env.OMC_REVIEW_ROUNDS = '1';
    await writeFixtures('REQUEST CHANGES', HEAD, []);
    // A HIGH finding that is fails-closed and new-surface is deferred by the critical floor: the round publishes COMMENT.
    const saved = JSON.parse(await readFile(artifactFile, 'utf8'));
    saved.findings = [
      { severity: 'HIGH', confidence: 'HIGH', direction: 'fails-closed', baseline: 'new-surface', file: 'src/a.ts', summary: 'Crash', shortSummary: 'Crash', failureScenario: 'Crash on empty input' },
    ];
    await writeFile(artifactFile, JSON.stringify(saved));
    const round = recordRound({ pr: PR, artifactFile, srcLines: 10, floor: 'critical', cwd: dir });
    expect(round.round).toBe(1);
    expect(round.deferred).toHaveLength(1);

    const earlier = review(4, 'CHANGES_REQUESTED', BOT, `${REPORT}

${ledger(1, OTHER_HEAD)}`);
    const calls: Call[] = [];
    const result = submitReview({
      repo: REPO,
      pr: PR,
      artifactFile,
      planFile,
      cwd: dir,
      dryRun: false,
      gh: fakeGh(hubWith({ reviews: [earlier] }), calls),
      warn: () => undefined,
    });

    expect(result.posted).toBe(true);
    expect(callsMatching(calls, '--method POST')).toHaveLength(1);
    expect(callsMatching(calls, '--method PUT')).toHaveLength(0);
    expect(result.staleReviewsDismissed).toBe(0);
  });

  it.each([false, true])('refuses a report that names a finding the round defers, before anything is posted (dry-run %s)', async (dryRun) => {
    const calls: Call[] = [];
    await recordDeferredRound([DEFERRED, PUBLISHED]);
    await writeFile(reportFile, '## Review\n\nToken is not checked in src/a.ts.\n');

    expect(() => submitReview(submitOptions({ dryRun, calls }))).toThrow(/defers: remove them from the report/);
    expect(callsMatching(calls, '--method POST')).toHaveLength(0);
    expect(callsMatching(calls, '--method PUT')).toHaveLength(0);
  });

  it('posts a report that names only a finding the round publishes', async () => {
    const calls: Call[] = [];
    await recordDeferredRound([DEFERRED, PUBLISHED]);
    await writeFile(reportFile, '## Review\n\nCrash on empty input in src/a.ts.\n');

    const result = submitReview(submitOptions({ calls }));

    expect(result).toMatchObject({ posted: true, event: 'REQUEST_CHANGES' });
    expect(callsMatching(calls, '--method POST')).toHaveLength(1);
  });

  it('does not refuse a report that names a deferred finding under the text of a published one', async () => {
    const calls: Call[] = [];
    const sameText = { ...PUBLISHED, summary: DEFERRED.summary, shortSummary: DEFERRED.shortSummary };
    await recordDeferredRound([DEFERRED, sameText]);
    await writeFile(reportFile, `## Review\n\n${DEFERRED.summary} in src/a.ts.\n`);

    const result = submitReview(submitOptions({ calls }));

    expect(result).toMatchObject({ posted: true });
    expect(callsMatching(calls, '--method POST')).toHaveLength(1);
  });

  it('does not refuse a report that names a deferred finding while the rounds are off', async () => {
    const calls: Call[] = [];
    await recordDeferredRound([DEFERRED, PUBLISHED]);
    delete process.env.OMC_REVIEW_ROUNDS;
    await writeFile(reportFile, '## Review\n\nToken is not checked in src/a.ts.\n');

    const result = submitReview(submitOptions({ calls }));

    expect(result).toMatchObject({ posted: true });
    expect(callsMatching(calls, '--method POST')).toHaveLength(1);
  });

  it('does not refuse a report that contains a deferred short summary only inside a longer word', async () => {
    const calls: Call[] = [];
    await recordDeferredRound([{ ...DEFERRED, summary: 'Token', shortSummary: 'Token' }, PUBLISHED]);
    await writeFile(reportFile, '## Review\n\nTokenizer is stale in src/a.ts.\n');

    const result = submitReview(submitOptions({ calls }));

    expect(result).toMatchObject({ posted: true });
    expect(callsMatching(calls, '--method POST')).toHaveLength(1);
  });

  it('refuses a report that names a deferred short summary as a whole word', async () => {
    const calls: Call[] = [];
    await recordDeferredRound([{ ...DEFERRED, summary: 'Token', shortSummary: 'Token' }, PUBLISHED]);
    await writeFile(reportFile, '## Review\n\nA Token, unchecked, in src/a.ts.\n');

    expect(() => submitReview(submitOptions({ calls }))).toThrow(/defers: remove them from the report/);
    expect(callsMatching(calls, '--method POST')).toHaveLength(0);
  });

  it.each([
    { neighbour: 'an underscore', line: '_Token_ is unchecked in src/a.ts.' },
    { neighbour: 'Han characters', line: '这是Token的问题 in src/a.ts.' },
    { neighbour: 'Hiragana characters', line: 'これはTokenです in src/a.ts.' },
    { neighbour: 'a Katakana prolonged sound mark', line: 'サーバーTokenのエラー in src/a.ts.' },
  ])('refuses a deferred short summary that stands next to $neighbour', async ({ line }) => {
    const calls: Call[] = [];
    await recordDeferredRound([{ ...DEFERRED, summary: 'Token', shortSummary: 'Token' }, PUBLISHED]);
    await writeFile(reportFile, `## Review\n\n${line}\n`);

    expect(() => submitReview(submitOptions({ calls }))).toThrow(/defers: remove them from the report/);
    expect(callsMatching(calls, '--method POST')).toHaveLength(0);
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
