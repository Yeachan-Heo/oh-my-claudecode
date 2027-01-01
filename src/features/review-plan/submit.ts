/**
 * `omc review submit`: publishes the saved review of a pull request and dismisses the account's own superseded
 * CHANGES_REQUESTED reviews. The event is the more cautious of the verdict of the round that recorded the review and the verdict of the findings
 * that round publishes while the rounds are on, and the verdict stored in the review artifact otherwise (REQUEST CHANGES, then
 * COMMENT, then APPROVE); never a flag of the caller. A deferred finding is not published, so it does not make the event
 * REQUEST CHANGES once a round is recorded.
 *
 * The dismissal rules, the ledger marker and the dismissal message follow docs/design/review-auto-dismiss-stale-changes-requested.md
 * of qwen-code (Apache-2.0). The plan must be for the pull request head, and the review is posted on that head: a plan for
 * another head, or a review that names another head, is refused before anything is posted. A review of the account that already holds the same report on the same
 * head is reused, so a repeated submission posts nothing twice. Dismissals run only when the posted event is COMMENT and the
 * plan covers every file of the pull request. Any open thread of the account blocks them. A failed read or dismissal is a
 * warning and a counter; it never undoes the posted review.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { readStoredReview, reviewVerdict, type ReviewVerdict, type StoredReview } from '../../tools/review-findings-tools.js';
import { partitionFindings } from '../review-rounds/floor.js';
import { readRoundsState, reviewFingerprint } from '../review-rounds/index.js';
import type { RoundRecord } from '../review-rounds/state.js';
import { roundsEnabled } from '../review-rounds/switch.js';

const SHA_PATTERN = /^[0-9a-f]{40,64}$/;
const REVIEWS_PAGE_SIZE = 100;
const PR_FILES_PAGE_SIZE = 100;
/** GitHub lists at most this many files of one pull request; a full list cannot prove coverage. */
const PR_FILES_LIMIT = 3000;
const LEDGER_AT_END = /<!-- omc-review-ledger (\{[^\n]*\}) -->$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DRY_RUN_PREVIEW_LINES = 10;
/** The state that GitHub gives a review posted with each event; a pending draft has another state and is never reused. */
const STATE_BY_EVENT: Record<ReviewEvent, string> = {
  APPROVE: 'APPROVED',
  REQUEST_CHANGES: 'CHANGES_REQUESTED',
  COMMENT: 'COMMENTED',
};

export type ReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';

const EVENT_BY_VERDICT: Record<ReviewVerdict, ReviewEvent> = {
  APPROVE: 'APPROVE',
  'REQUEST CHANGES': 'REQUEST_CHANGES',
  COMMENT: 'COMMENT',
};

export interface GhResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Runs gh with the given arguments; `input` is written to its stdin. Injectable for tests. */
export type GhRunner = (args: string[], input?: string) => GhResult;

export const defaultGhRunner: GhRunner = (args, input) => {
  const result = spawnSync('gh', args, { encoding: 'utf8', input, windowsHide: true, timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
};

export interface SubmitOptions {
  /** owner/name of the repository that holds the pull request. */
  repo: string;
  pr: number;
  /** Absolute path of the saved review, `.omc/reviews/<review-id>.json`. */
  artifactFile: string;
  /** Absolute path of the plan written by `omc review plan --out`. */
  planFile: string;
  /** Project directory: the Markdown report must lie under it. Defaults to the working directory. */
  cwd?: string;
  /**
   * Review round of this submission; a stale review is dismissed only when its round is below this one. Omitted: one above
   * the highest round in the account's own reviews of the pull request.
   */
  round?: number;
  dryRun: boolean;
  gh?: GhRunner;
  warn?: (message: string) => void;
}

export interface SubmitResult {
  /** True when this call posted the review. */
  posted: boolean;
  /**
   * True when the account already holds this review on the head, so nothing was posted and `reviewId` is that review's id.
   */
  reused: boolean;
  dryRun: boolean;
  event: ReviewEvent;
  /** `proven` when the plan covers every file of the pull request and leaves no file uncovered. */
  coverage: 'proven' | 'unproven';
  reviewId?: number;
  staleReviewsDismissed: number;
  staleReviewDismissalFailures: number;
  /** Review ids that a full submission would dismiss. Filled only in dry-run. */
  plannedDismissals: number[];
  /** First lines of the review body that a full submission would post. Filled only in dry-run. */
  bodyPreview?: string[];
}

/** A refusal or a failed call. The message carries no token and no review body. */
class SubmitError extends Error {}

const planSchema = z.object({
  head: z.string().regex(SHA_PATTERN),
  units: z.array(z.object({ files: z.array(z.string()) })),
  excluded: z.array(z.object({ path: z.string() })),
  uncovered: z.array(z.string()),
});
const pullSchema = z.object({ head: z.object({ sha: z.string().regex(SHA_PATTERN) }) });
const userSchema = z.object({ login: z.string().min(1) });
const reviewsSchema = z.array(
  z.object({
    id: z.number().int(),
    state: z.string(),
    body: z.string().nullable(),
    user: z.object({ login: z.string() }).nullable(),
  }),
);
const prFilesSchema = z.array(z.object({ filename: z.string(), previous_filename: z.string().optional() }));
const createdSchema = z.object({ id: z.number().int() });
const threadsSchema = z.object({
  data: z.object({
    repository: z
      .object({
        pullRequest: z
          .object({
            reviewThreads: z.object({
              pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
              nodes: z.array(
                z.object({
                  isResolved: z.boolean(),
                  comments: z.object({
                    nodes: z.array(z.object({ author: z.object({ login: z.string() }).nullable() })),
                  }),
                }),
              ),
            }),
          })
          .nullable(),
      })
      .nullable(),
  }),
});
const ledgerSchema = z.object({ round: z.number().int().min(1), head: z.string() });

type Reviews = z.infer<typeof reviewsSchema>;
type Plan = z.infer<typeof planSchema>;

/** The first page of the review threads with the root comment of each thread; the cursor walks the rest. */
const THREADS_QUERY =
  'query($owner: String!, $name: String!, $number: Int!, $cursor: String) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { isResolved comments(first: 1) { nodes { author { login } } } } } } } }';

function firstLine(text: string): string {
  return text.trim().split('\n')[0].slice(0, 200);
}

function endpointOf(args: string[]): string {
  return args.find((arg) => arg.startsWith('repos/') || arg === 'graphql' || arg === 'user') ?? 'gh api';
}

function ghText(gh: GhRunner, args: string[], input?: string): string {
  const result = gh(args, input);
  if (result.status !== 0) {
    throw new SubmitError(`${endpointOf(args)} failed: ${firstLine(result.stderr) || `exit ${result.status}`}`);
  }
  return result.stdout;
}

function ghJson<S extends z.ZodTypeAny>(gh: GhRunner, args: string[], schema: S, input?: string): z.infer<S> {
  const stdout = ghText(gh, args, input);
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new SubmitError(`${endpointOf(args)} replied with text that is not JSON`);
  }
  const result = schema.safeParse(parsed);
  if (!result.success) throw new SubmitError(`${endpointOf(args)} replied with an unexpected shape`);
  return result.data;
}

/** The login of the token's account. A failed read is a warning: the review is then published without reuse or dismissal. */
function readLogin(gh: GhRunner, warn: (message: string) => void): string | undefined {
  try {
    return ghJson(gh, ['api', 'user'], userSchema).login.toLowerCase();
  } catch (error) {
    warn(
      `warning: your account could not be read (${error instanceof Error ? error.message : String(error)}): no earlier review is reused or dismissed, and without --round the review is round 1`,
    );
    return undefined;
  }
}

function readPlan(file: string): Plan {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new SubmitError(`${file}: cannot read the plan (${error instanceof Error ? error.message : String(error)})`);
  }
  const result = planSchema.safeParse(parsed);
  if (!result.success) throw new SubmitError(`${file}: not a review plan with a head, units, excluded paths and an uncovered list`);
  return result.data;
}

/** The path as the disk resolves it, so a symlink cannot lead a report out of the project. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function readReport(reportPath: string | undefined, cwd: string): string {
  if (reportPath === undefined) {
    throw new SubmitError('the review has no Markdown report: attach one with omc review save-artifact first');
  }
  const inside = relative(realPath(cwd), realPath(reportPath));
  if (inside === '' || isAbsolute(inside) || inside === '..' || inside.startsWith(`..${sep}`)) {
    throw new SubmitError(`${reportPath}: the report must lie under the project directory ${cwd}`);
  }
  try {
    return readFileSync(reportPath, 'utf8').trimEnd();
  } catch (error) {
    throw new SubmitError(`${reportPath}: cannot read the report (${error instanceof Error ? error.message : String(error)})`);
  }
}

/** The ledger of a review: the marker that ends its body, or undefined when the body has none. */
function ledgerOf(body: string): { round: number; head: string } | undefined {
  const match = LEDGER_AT_END.exec(body.trimEnd());
  if (match === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]);
  } catch {
    return undefined;
  }
  const result = ledgerSchema.safeParse(parsed);
  return result.success ? result.data : undefined;
}

/** The body of a review without its trailing ledger marker. */
function reportOf(body: string): string {
  return body.trimEnd().replace(LEDGER_AT_END, '').trimEnd();
}

function listReviews(gh: GhRunner, pullPath: string): Reviews {
  const all: Reviews = [];
  for (let page = 1; ; page++) {
    const batch = ghJson(gh, ['api', `${pullPath}/reviews?per_page=${REVIEWS_PAGE_SIZE}&page=${page}`], reviewsSchema);
    all.push(...batch);
    if (batch.length < REVIEWS_PAGE_SIZE) return all;
  }
}

function listPullFiles(gh: GhRunner, pullPath: string): z.infer<typeof prFilesSchema> {
  const all: z.infer<typeof prFilesSchema> = [];
  for (let page = 1; ; page++) {
    const batch = ghJson(gh, ['api', `${pullPath}/files?per_page=${PR_FILES_PAGE_SIZE}&page=${page}`], prFilesSchema);
    all.push(...batch);
    if (batch.length < PR_FILES_PAGE_SIZE || all.length >= PR_FILES_LIMIT) return all;
  }
}

/**
 * Whether the plan proves coverage: it leaves no file uncovered and holds every file of the pull request, on both sides of
 * a rename, as a unit file or an excluded file. A pull request at the file limit cannot be proven.
 */
function planCoversPull(plan: Plan, files: z.infer<typeof prFilesSchema>): boolean {
  if (plan.uncovered.length > 0 || files.length >= PR_FILES_LIMIT) return false;
  const held = new Set([...plan.units.flatMap((unit) => unit.files), ...plan.excluded.map((file) => file.path)]);
  return files.every(
    (file) => held.has(file.filename) && (file.previous_filename === undefined || held.has(file.previous_filename)),
  );
}

/** Open threads whose root comment belongs to the account. Walks every page of reviewThreads. */
function countOwnOpenThreads(gh: GhRunner, repo: string, pr: number, login: string): number {
  const [owner, name] = repo.split('/');
  let open = 0;
  let cursor: string | undefined;
  do {
    const args = ['api', 'graphql', '-f', `query=${THREADS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${pr}`];
    if (cursor !== undefined) args.push('-f', `cursor=${cursor}`);
    const threads = ghJson(gh, args, threadsSchema).data.repository?.pullRequest?.reviewThreads;
    if (threads === undefined) throw new SubmitError(`${repo}#${pr}: the pull request is not readable`);
    for (const thread of threads.nodes) {
      const author = thread.comments.nodes[0]?.author?.login;
      if (!thread.isResolved && author !== undefined && author.toLowerCase() === login) open++;
    }
    const { hasNextPage, endCursor } = threads.pageInfo;
    if (hasNextPage && endCursor === null) throw new SubmitError(`${repo}#${pr}: a review thread page has no cursor`);
    cursor = hasNextPage ? (endCursor ?? undefined) : undefined;
  } while (cursor !== undefined);
  return open;
}

/** The round after the highest round in the ledgers of the account's own reviews. */
function nextRound(reviews: Reviews, login: string): number {
  let highest = 0;
  for (const review of reviews) {
    if (review.user?.login.toLowerCase() !== login) continue;
    highest = Math.max(highest, ledgerOf(review.body ?? '')?.round ?? 0);
  }
  return highest + 1;
}

/** The account's review that already holds this report on this head with this event, if one is published. */
function findPostedReview(
  reviews: Reviews,
  login: string,
  headSha: string,
  report: string,
  event: ReviewEvent,
): Reviews[number] | undefined {
  return reviews.find(
    (review) =>
      review.state === STATE_BY_EVENT[event] &&
      review.user?.login.toLowerCase() === login &&
      ledgerOf(review.body ?? '')?.head === headSha &&
      reportOf(review.body ?? '') === report,
  );
}

/**
 * Ids of the account's CHANGES_REQUESTED reviews that this review supersedes: the same account, a trailing ledger marker,
 * a review id below the new one (when it is known) and a round below the current one.
 */
function supersededReviewIds(reviews: Reviews, login: string, newReviewId: number | undefined, round: number): number[] {
  return reviews
    .filter((review) => {
      if (review.state !== 'CHANGES_REQUESTED') return false;
      if (review.user?.login.toLowerCase() !== login) return false;
      if (newReviewId !== undefined && review.id >= newReviewId) return false;
      const ledger = ledgerOf(review.body ?? '');
      return ledger !== undefined && ledger.round < round;
    })
    .map((review) => review.id);
}

interface DismissalContext {
  gh: GhRunner;
  warn: (message: string) => void;
  repo: string;
  pr: number;
  pullPath: string;
  headSha: string;
  round: number;
  login: string;
  /** The reviews of the pull request, read before the review was posted. */
  reviews: Reviews;
  /** The id of the review on the pull request that this submission made or reused; undefined in dry-run for a new review. */
  newReviewId: number | undefined;
  dryRun: boolean;
}

interface DismissalPass {
  ids: number[];
  failures: number;
}

/** Dismisses the superseded reviews. A failed thread read blocks all dismissals and counts once. */
function dismissSuperseded(ctx: DismissalContext): DismissalPass {
  const candidates = supersededReviewIds(ctx.reviews, ctx.login, ctx.newReviewId, ctx.round);
  if (candidates.length === 0) return { ids: [], failures: 0 };
  try {
    const open = countOwnOpenThreads(ctx.gh, ctx.repo, ctx.pr, ctx.login);
    if (open > 0) {
      ctx.warn(`warning: ${open} open review thread(s) of your account block dismissing ${candidates.length} superseded review(s)`);
      return { ids: [], failures: 0 };
    }
  } catch (error) {
    ctx.warn(`warning: stale reviews not dismissed: ${error instanceof Error ? error.message : String(error)}`);
    return { ids: [], failures: 1 };
  }
  if (ctx.dryRun) return { ids: candidates, failures: 0 };

  const message = `Superseded by round ${ctx.round} review at ${ctx.headSha.slice(0, 7)}: 0 blocking findings remain.`;
  const dismissed: number[] = [];
  let failures = 0;
  for (const id of candidates) {
    try {
      ghText(ctx.gh, ['api', '--method', 'PUT', `${ctx.pullPath}/reviews/${id}/dismissals`, '--input', '-'], JSON.stringify({ message }));
      dismissed.push(id);
    } catch (error) {
      failures++;
      ctx.warn(`warning: review ${id} not dismissed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { ids: dismissed, failures };
}

/**
 * The verdict to publish. Without the rounds, or with no round recorded for this review (matched by fingerprint), it is the verdict
 * stored with the review. With a recorded round it is the more cautious of the round's verdict and the verdict of the findings
 * that round publishes, so a deferred blocking finding is not posted as REQUEST CHANGES.
 */
function publishedVerdict(review: StoredReview, pr: number, cwd: string): ReviewVerdict {
  if (!roundsEnabled()) return review.verdict;
  const round = recordedRound(review, pr, cwd);
  if (round === undefined) return review.verdict;
  const published = reviewVerdict(partitionFindings(review.findings, round.floor).publish, review.profile);
  return moreCautious(round.verdict, published);
}

/** The round recorded for this review, matched by fingerprint. Undefined when none is recorded. */
function recordedRound(review: StoredReview, pr: number, cwd: string): RoundRecord | undefined {
  const fingerprint = reviewFingerprint(review);
  return readRoundsState(pr, cwd).rounds.find((record) => record.fingerprint === fingerprint);
}

/**
 * A letter or a digit that joins a word. The scripts written without spaces between words are not: a name inside a run of them is
 * a whole word. Script_Extensions is tested, since a mark such as U+30FC is Common by script but belongs to Katakana and Hiragana.
 */
const WORD_CHARACTER =
  /^(?![\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}])[\p{L}\p{N}]$/u;

/** Whether the fragment occurs in the text as whole words: no word character on either side of it. */
function namesWhole(text: string, fragment: string): boolean {
  for (let at = text.indexOf(fragment); at !== -1; at = text.indexOf(fragment, at + 1)) {
    const before = [...text.slice(Math.max(0, at - 2), at)].pop() ?? '';
    const after = [...text.slice(at + fragment.length, at + fragment.length + 2)][0] ?? '';
    if (!WORD_CHARACTER.test(before) && !WORD_CHARACTER.test(after)) return true;
  }
  return false;
}

/**
 * Refuses a report that names a finding which the recorded round defers. The report is free Markdown, so the check looks for the
 * summary or the short summary of each deferred finding as written, as whole words. A text that the round also publishes is not a
 * leak. Only the count is reported, never the text.
 */
function refuseDeferredInReport(round: RoundRecord | undefined, report: string): void {
  if (round === undefined) return;
  const published = new Set(round.publish.flatMap((finding) => [finding.summary.trim(), finding.shortSummary.trim()]));
  const named = round.deferred.filter((finding) =>
    [finding.summary, finding.shortSummary].some((text) => {
      const trimmed = text.trim();
      return trimmed !== '' && !published.has(trimmed) && namesWhole(report, trimmed);
    }),
  );
  if (named.length > 0) {
    throw new SubmitError(
      `the report names ${named.length} finding(s) that this review round defers: remove them from the report and save it again`,
    );
  }
}

function moreCautious(first: ReviewVerdict, second: ReviewVerdict): ReviewVerdict {
  if (first === 'REQUEST CHANGES' || second === 'REQUEST CHANGES') return 'REQUEST CHANGES';
  if (first === 'COMMENT' || second === 'COMMENT') return 'COMMENT';
  return 'APPROVE';
}

/**
 * Publishes the saved review and, when the event is COMMENT and the plan proves coverage, dismisses the superseded
 * reviews. Refused unless OMC_ENABLE_REVIEW_SUBMIT=1, and nothing is called before that check. Refused as well when the
 * plan is not for the pull request head, when the review does not name that head, or when the report names a finding that
 * the recorded round defers, before anything is posted.
 */
export function submitReview(options: SubmitOptions): SubmitResult {
  if (process.env.OMC_ENABLE_REVIEW_SUBMIT !== '1') {
    throw new SubmitError('omc review submit is off: set OMC_ENABLE_REVIEW_SUBMIT=1 to publish a review');
  }
  if (!REPO_PATTERN.test(options.repo)) throw new SubmitError(`${options.repo}: expected owner/name`);
  if (!Number.isInteger(options.pr) || options.pr < 1) throw new SubmitError(`${options.pr}: not a pull request number`);
  if (options.round !== undefined && (!Number.isInteger(options.round) || options.round < 1)) {
    throw new SubmitError(`${options.round}: not a round number`);
  }

  const gh = options.gh ?? defaultGhRunner;
  const warn = options.warn ?? ((message: string) => console.error(message));
  const saved = readStoredReview(options.artifactFile);
  const event = EVENT_BY_VERDICT[publishedVerdict(saved, options.pr, options.cwd ?? process.cwd())];
  const report = readReport(saved.reportPath, options.cwd ?? process.cwd());
  const plan = readPlan(options.planFile);
  const pullPath = `repos/${options.repo}/pulls/${options.pr}`;
  const headSha = ghJson(gh, ['api', pullPath], pullSchema).head.sha;
  if (plan.head !== headSha) {
    throw new SubmitError(
      `the plan is for ${plan.head}, but the pull request head is ${headSha}: run omc review plan on the head and submit with that plan`,
    );
  }
  if (saved.headSha !== headSha) {
    throw new SubmitError(
      saved.headSha === undefined
        ? `the review does not name its head: repeat the review on ${headSha} and save it with headSha ${headSha}`
        : `the review is for ${saved.headSha}, but the pull request head is ${headSha}: repeat the review on the head`,
    );
  }

  refuseDeferredInReport(roundsEnabled() ? recordedRound(saved, options.pr, options.cwd ?? process.cwd()) : undefined, report);

  const login = readLogin(gh, warn);
  // Without the account the reviews cannot be told apart from others, so none is read, reused or dismissed.
  const reviews: Reviews = login === undefined ? [] : listReviews(gh, pullPath);
  const coverage: SubmitResult['coverage'] = planCoversPull(plan, listPullFiles(gh, pullPath)) ? 'proven' : 'unproven';
  // A saved REQUEST CHANGES keeps the earlier blocking review, also when its blocking finding is deferred and the round publishes COMMENT.
  const dismissalsEligible = login !== undefined && event === 'COMMENT' && coverage === 'proven' && saved.verdict !== 'REQUEST CHANGES';

  const posted = login === undefined ? undefined : findPostedReview(reviews, login, headSha, report, event);
  const reusedId = posted?.id;
  // A reused review keeps the round it was posted with; a new one is one above the highest round of the account.
  const reusedRound = posted === undefined ? undefined : ledgerOf(posted.body ?? '')?.round;
  const round = options.round ?? reusedRound ?? (login === undefined ? 1 : nextRound(reviews, login));
  let reviewId: number | undefined = reusedId;
  if (reusedId === undefined && !options.dryRun) {
    const marker = `<!-- omc-review-ledger ${JSON.stringify({ round, head: headSha })} -->`;
    const body = `${report}\n\n${marker}`;
    reviewId = ghJson(
      gh,
      ['api', '--method', 'POST', `${pullPath}/reviews`, '--input', '-'],
      createdSchema,
      JSON.stringify({ commit_id: headSha, event, body }),
    ).id;
  }

  const stale: DismissalPass = dismissalsEligible
    ? dismissSuperseded({
        gh,
        warn,
        repo: options.repo,
        pr: options.pr,
        pullPath,
        headSha,
        round,
        login,
        reviews,
        newReviewId: reviewId,
        dryRun: options.dryRun,
      })
    : { ids: [], failures: 0 };

  return {
    posted: !options.dryRun && reusedId === undefined,
    reused: reusedId !== undefined,
    dryRun: options.dryRun,
    event,
    coverage,
    ...(reviewId === undefined ? {} : { reviewId }),
    staleReviewsDismissed: options.dryRun ? 0 : stale.ids.length,
    staleReviewDismissalFailures: stale.failures,
    plannedDismissals: options.dryRun ? stale.ids : [],
    ...(options.dryRun ? { bodyPreview: report.split('\n').slice(0, DRY_RUN_PREVIEW_LINES) } : {}),
  };
}
