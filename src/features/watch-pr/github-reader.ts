/**
 * Live read-only GitHub acquisition for watch-pr.
 *
 * One bounded, explicit-target observation: every argv element is built here
 * from validated data, `gh` runs without a shell, and each snapshot is parsed
 * at the boundary into the existing WatchSnapshot model. Titles, comments, and
 * branch names are only ever read from stdout. Nothing here discovers PRs,
 * polls, schedules, merges, authenticates, or writes.
 *
 * Every read after `pr view` is bound to the head SHA that view reported. A
 * head that moves between observations is a legitimate new observation; a head
 * that moves during one read invalidates the affected surfaces instead of
 * retrying, so a mixed observation can never come back clear.
 *
 * Mechanism credit: the review-thread pagination and check resolution shapes
 * derive from pstack's watch-pr `GhGitHubReader` (see docs/CREDITS.md).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { hardenWindowsExeSearch } from '../../utils/windows-search.js';
import { WatchQueryError } from './runner.js';
import {
  parseWatchObservation,
  type WatchChecks,
  type WatchIdentity,
  type WatchNonEmpty,
  type WatchObservation,
  type WatchQueryFailure,
  type WatchSnapshot,
} from './snapshots.js';

const MAX_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_KILL_GRACE_MS = 10_000;
const MAX_TARGETS = 1000;
const MAX_PAGES = 100;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_KILL_GRACE_MS = 2_000;
const MAX_DETAIL = 4096;
const SHA = /^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/;
const OWNER = /^[a-zA-Z0-9-]+$/;
const REPO = /^[a-zA-Z0-9_.-]+$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const EXIT_STOP = { timeout: 124, cancelled: 130, 'output-limit': 125 } as const;

export interface GhCommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Set when the executor stopped the child instead of letting it exit. */
  readonly stop?: 'timeout' | 'cancelled' | 'output-limit';
}
/** Narrow transport seam: argv only, no shell. Tests inject fixtures here. */
export type GhExecutor = (argv: readonly string[], signal?: AbortSignal) => Promise<GhCommandResult>;

export interface GhProcessLimits {
  readonly ghBinary?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly killGraceMs?: number;
  readonly signal?: AbortSignal;
}

function positive(value: number, name: string, max?: number): number {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${name} must be a positive finite number`);
  if (max !== undefined && value > max) throw new RangeError(`${name} must be at most ${max}`);
  return value;
}

/** Longest prefix of `text` whose UTF-8 length fits in `limit` bytes. */
function prefixBytes(text: string, limit: number): string {
  if (Buffer.byteLength(text) <= limit) return text;
  let kept = '';
  let used = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (used + size > limit) break;
    kept += char;
    used += size;
  }
  return kept;
}

function waitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once('exit', () => resolve()));
}

function terminateTree(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
  if (process.platform === 'win32') {
    if (child.pid === undefined) return Promise.resolve();
    return new Promise((resolve) => {
      let finished = false;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        resolve();
      };
      try {
        // taskkill /T walks the live tree; killing the root first would orphan descendants.
        // Wait for taskkill to exit so settlement never races a still-running killer or child.
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          stdio: 'ignore', windowsHide: true, cwd: tmpdir(),
        });
        killer.once('error', () => {
          try { child.kill(signal); } catch { /* already exited */ }
          finish();
        });
        killer.once('close', finish);
      } catch {
        try { child.kill(signal); } catch { /* already exited */ }
        finish();
      }
    });
  }
  if (child.pid !== undefined) {
    try {
      // POSIX children are spawned detached, so a negative PID reaches descendants.
      process.kill(-child.pid, signal);
      return waitForExit(child);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return waitForExit(child);
    }
  }
  try { child.kill(signal); } catch { /* already exited */ }
  return waitForExit(child);
}

/** The real transport: `gh` as a child process, no shell, bounded time and output. */
export function createGhProcessExecutor(limits: GhProcessLimits = {}): GhExecutor {
  const ghBinary = limits.ghBinary ?? 'gh';
  if (!ghBinary.trim()) throw new RangeError('gh binary must be nonempty');
  const timeoutMs = positive(limits.timeoutMs ?? DEFAULT_TIMEOUT_MS, 'timeoutMs', MAX_TIMEOUT_MS);
  const maxOutputBytes = Math.floor(positive(limits.maxOutputBytes ?? MAX_OUTPUT_BYTES, 'maxOutputBytes'));
  const killGraceMs = positive(limits.killGraceMs ?? DEFAULT_KILL_GRACE_MS, 'killGraceMs', MAX_KILL_GRACE_MS);
  // Library callers can reach the executor without the standalone CLI entry.
  // Harden before any spawn so a repository-local gh.exe cannot be selected.
  hardenWindowsExeSearch();
  const external = limits.signal;
  return (argv, callSignal) => new Promise((resolve, reject) => {
    const signal = callSignal ?? external;
    if (signal?.aborted) return resolve({ code: EXIT_STOP.cancelled, stdout: '', stderr: '', stop: 'cancelled' });
    const child = spawn(ghBinary, [...argv], {
      stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true,
      detached: process.platform !== 'win32',
    });
    let stdout = '';
    let stderr = '';
    // Shared across both streams so maxOutputBytes bounds their sum and the
    // bytes actually retained, never just one stream.
    let retained = 0;
    let stop: GhCommandResult['stop'];
    let settled = false;
    let terminating = Promise.resolve();
    function settle(code: number, error?: unknown): void {
      if (settled) return;
      settled = true;
      cleanup();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      if (error !== undefined) reject(error);
      else resolve({ code, stdout, stderr, ...(stop ? { stop } : {}) });
    }
    // One stop path for timeout, cancellation, and output overflow. It requests
    // tree-aware termination, then force-kills and settles after a grace period
    // even when descendants keep the inherited pipes open or the leader closes
    // first while remaining descendants ignore SIGTERM.
    function finish(reason: NonNullable<GhCommandResult['stop']>): void {
      if (stop !== undefined || settled) return;
      stop = reason;
      const sigterm = terminateTree(child, 'SIGTERM');
      // The forced tree kill runs after the grace period even when the leader has already closed,
      // and settlement waits for it, so descendants that ignore SIGTERM never outlive the call.
      terminating = new Promise<void>((resolve) => {
        setTimeout(() => {
          const forced = terminateTree(child, 'SIGKILL');
          void Promise.all([sigterm, forced]).then(() => resolve());
        }, killGraceMs);
      });
      void terminating.then(() => settle(EXIT_STOP[reason]));
    }
    function append(chunk: string, stream: 'stdout' | 'stderr'): void {
      if (stop !== undefined) return;
      const size = Buffer.byteLength(chunk);
      const kept = retained + size <= maxOutputBytes ? chunk : prefixBytes(chunk, maxOutputBytes - retained);
      if (stream === 'stdout') stdout += kept;
      else stderr += kept;
      retained += Buffer.byteLength(kept);
      if (kept.length < chunk.length) finish('output-limit');
    }
    const onAbort = () => finish('cancelled');
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => append(chunk, 'stdout'));
    child.stderr.on('data', (chunk: string) => append(chunk, 'stderr'));
    child.on('error', (error) => settle(-1, error));
    child.on('close', (code) => {
      const reason = stop;
      if (reason === undefined) settle(code ?? -1);
      else void terminating.then(() => settle(EXIT_STOP[reason]));
    });
  });
}

export interface GhWatchReaderOptions extends GhProcessLimits {
  /** Defaults to the real `gh` process executor. */
  readonly executor?: GhExecutor;
  /**
   * Evidence that branch protection or rulesets require an approval. Default
   * true: an unproven requirement is treated as required, never inferred from
   * an empty reviewDecision.
   */
  readonly reviewRequired?: boolean;
}

// One error identity: the runner unwraps WatchQueryError.failure, so the reader
// throws the same class the runner catches instead of a parallel one.
const ReaderQueryError = WatchQueryError;

const firstLine = (value: string): string => value.trim().split(/\r?\n/, 1)[0]?.slice(0, 240) ?? '';
const clip = (value: string): string => (value.length > MAX_DETAIL ? `${value.slice(0, MAX_DETAIL - 3)}...` : value);
const raw = (value: unknown): string => {
  try {
    return clip(JSON.stringify(value) ?? String(value));
  } catch {
    return clip(String(value));
  }
};
function missing(path: string, value?: unknown): never {
  throw new ReaderQueryError({
    kind: 'missing-key', retryable: true,
    detail: value === undefined ? `missing ${path}` : clip(`invalid ${path}: ${raw(value)}`),
  });
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function record(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) missing(path, value);
  return value;
}
function list(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value)) missing(path, value);
  return value;
}
function at(value: unknown, path: readonly string[]): unknown {
  let current = value;
  for (const key of path) {
    const object = record(current, path.join('.'));
    if (!(key in object)) missing(path.join('.'));
    current = object[key];
  }
  return current;
}
function text(value: unknown, path: string): string {
  if (typeof value !== 'string') missing(path, value);
  return value;
}
const nullableText = (value: unknown, path: string): string | null => (value === null ? null : text(value, path));
function enumValue<const V extends readonly string[]>(value: unknown, values: V, path: string): V[number] {
  if (typeof value === 'string') for (const candidate of values) if (candidate === value) return candidate;
  return missing(path, value);
}

const MERGE_STATES = ['BEHIND', 'BLOCKED', 'CLEAN', 'CONFLICTING', 'DIRTY', 'DRAFT', 'HAS_HOOKS', 'UNKNOWN', 'UNSTABLE'] as const;
const MERGEABLE = ['MERGEABLE', 'CONFLICTING', 'UNKNOWN'] as const;
const REVIEW_DECISIONS = ['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'] as const;
const PR_STATES = ['OPEN', 'CLOSED', 'MERGED'] as const;

const PR_VIEW_FIELDS = 'number,url,state,isDraft,mergeable,mergeStateStatus,reviewDecision,headRefOid,headRefName,baseRefName,mergedAt';
// Read-only selections only. Both page queries select the pull request head so
// every page can be bound to the head the facts read reported; the page queries
// also accept $after so `gh api --paginate` could consume them, but the reader
// walks the cursor itself so a missing page fails instead of truncating.
const REVIEW_THREADS_QUERY =
  'query ReviewThreads($owner: String!, $repo: String!, $pr: Int!, $after: String) {' +
  ' repository(owner: $owner, name: $repo) { pullRequest(number: $pr) {' +
  ' headRefOid reviewThreads(first: 100, after: $after) {' +
  ' pageInfo { hasNextPage endCursor }' +
  ' nodes { id isResolved comments(first: 1) { nodes { author { login } } } }' +
  ' } } } }';
const CHECK_ROLLUP_QUERY =
  'query PrCheckRollup($owner: String!, $repo: String!, $pr: Int!, $after: String) {' +
  ' repository(owner: $owner, name: $repo) { pullRequest(number: $pr) {' +
  ' headRefOid commits(last: 1) { nodes { commit { oid statusCheckRollup {' +
  ' contexts(first: 100, after: $after) {' +
  ' pageInfo { hasNextPage endCursor }' +
  ' nodes { __typename ... on CheckRun { name status conclusion } ... on StatusContext { context state } }' +
  ' } } } } } } } }';

export interface GhTarget {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
}

/** Boundary validation for explicitly supplied targets. Never guesses or discovers. */
function validateTargets(targets: readonly GhTarget[]): WatchNonEmpty<GhTarget> {
  if (targets.length === 0) throw new RangeError('at least one explicit repository and PR target is required');
  if (targets.length > MAX_TARGETS) throw new RangeError(`at most ${MAX_TARGETS} targets are supported`);
  const seen = new Set<string>();
  for (const target of targets) {
    if (!OWNER.test(target.owner)) throw new RangeError(`invalid repository owner: ${raw(target.owner)}`);
    if (!REPO.test(target.repo)) throw new RangeError(`invalid repository name: ${raw(target.repo)}`);
    if (!Number.isSafeInteger(target.number) || target.number < 1) throw new RangeError(`invalid PR number: ${raw(target.number)}`);
    const key = `${target.owner.toLowerCase()}/${target.repo.toLowerCase()}#${target.number}`;
    if (seen.has(key)) throw new RangeError(`duplicate target ${key}`);
    seen.add(key);
  }
  return [targets[0], ...targets.slice(1)];
}

const repoFlag = (target: GhTarget): string => `${target.owner}/${target.repo}`;

interface CheckRow {
  readonly name: string;
  readonly state: 'pass' | 'fail' | 'pending' | 'skipping' | 'cancel';
}

function rollupCheck(value: unknown, path: string): CheckRow {
  const node = record(value, path);
  const typename = node.__typename;
  // An unknown union member is malformed data, not something to drop beside
  // passing checks: the whole rollup becomes unavailable.
  if (typename !== 'CheckRun' && typename !== 'StatusContext') missing(`${path}.__typename`, typename);
  const name = text(typename === 'CheckRun' ? node.name : node.context, `${path}.name`);
  if (typename === 'CheckRun') {
    const status = text(node.status, `${path}.status`).toUpperCase();
    if (status !== 'COMPLETED') return { name, state: 'pending' };
    const conclusion = nullableText(node.conclusion, `${path}.conclusion`)?.toUpperCase() ?? '';
    if (conclusion === 'SUCCESS') return { name, state: 'pass' };
    if (conclusion === 'NEUTRAL' || conclusion === 'SKIPPED') return { name, state: 'skipping' };
    if (conclusion === 'CANCELLED') return { name, state: 'cancel' };
    return { name, state: 'fail' };
  }
  const state = text(node.state, `${path}.state`).toUpperCase();
  if (state === 'PENDING' || state === 'EXPECTED') return { name, state: 'pending' };
  return { name, state: state === 'SUCCESS' ? 'pass' : 'fail' };
}

/** Reads hasNextPage/endCursor. A page that claims more but has no cursor fails closed. */
function endCursor(value: unknown, path: string): string | null {
  const page = record(value, path);
  if (typeof page.hasNextPage !== 'boolean') missing(`${path}.hasNextPage`, page.hasNextPage);
  const cursor = nullableText(page.endCursor, `${path}.endCursor`);
  if (page.hasNextPage && cursor === null) missing(`${path}.endCursor while hasNextPage is true`, cursor);
  return page.hasNextPage ? cursor : null;
}

export interface GhWatchReader {
  (targets: WatchNonEmpty<WatchIdentity>): Promise<WatchNonEmpty<WatchSnapshot>>;
}

/** Injected-reader adapter: validates identity drift, keeps a changed head legitimate. */
export function createGhWatchReader(options: GhWatchReaderOptions = {}): GhWatchReader {
  const executor = options.executor ?? createGhProcessExecutor(options);
  const reviewRequired = options.reviewRequired ?? true;
  return async (targets) => {
    const explicit = targets.map((target) => ({ owner: target.owner, repo: target.repo, number: target.number }));
    const snapshots = await captureSnapshots([explicit[0], ...explicit.slice(1)], {
      executor, reviewRequired, signal: options.signal,
    });
    snapshots.forEach((row, index) => {
      const target = targets[index];
      if (target === undefined) throw new ReaderQueryError({ kind: 'invalid-context', retryable: false, detail: 'incomplete observation' });
      // Repository and PR are pinned by the explicit target. A head change is a
      // legitimate observation; a base or head-branch change is drift.
      const same = row.identity.owner === target.owner && row.identity.repo === target.repo &&
        row.identity.number === target.number && row.identity.baseRefName === target.baseRefName &&
        row.identity.headRefName === target.headRefName;
      if (!same) throw new ReaderQueryError({
        kind: 'invalid-context', retryable: false,
        detail: `snapshot ${index} changed repository, PR, base, or head branch`,
      });
    });
    return [snapshots[0], ...snapshots.slice(1)];
  };
}

export interface CaptureOptions {
  readonly targets: readonly GhTarget[];
  readonly mode: WatchObservation['mode'];
  readonly now: () => number;
  readonly executor: GhExecutor;
  readonly reviewRequired?: boolean;
  readonly sequence?: number;
  readonly signal?: AbortSignal;
}

/** One complete ordered observation of the explicit targets. Returns nothing on any read failure. */
export async function captureGithubObservation(options: CaptureOptions): Promise<WatchObservation> {
  const targets = validateTargets(options.targets);
  if (options.mode === 'single' && targets.length !== 1) throw new RangeError('single mode requires exactly one target');
  const snapshots = await captureSnapshots(targets, {
    executor: options.executor,
    reviewRequired: options.reviewRequired ?? true,
    signal: options.signal,
  });
  // Individual surface reads may record cancellation as unavailable data.
  // Never emit an interrupted one-shot capture as a successful observation.
  if (options.signal?.aborted) throw cancelled();
  return parseWatchObservation({
    schemaVersion: 1,
    sequence: options.sequence ?? 1,
    observedAt: new Date(options.now()).toISOString(),
    mode: options.mode,
    targets: snapshots.map((row) => row.identity),
    snapshots,
  });
}

interface SnapshotOptions {
  readonly executor: GhExecutor;
  readonly reviewRequired: boolean;
  readonly signal?: AbortSignal;
}

async function captureSnapshots(targets: WatchNonEmpty<GhTarget>, options: SnapshotOptions): Promise<WatchNonEmpty<WatchSnapshot>> {
  const rows: WatchSnapshot[] = [];
  // Sequential, ordered: one target fully read before the next, so a failure
  // never yields a partially ordered observation.
  for (const target of targets) rows.push(await snapshot(target, options));
  return [rows[0], ...rows.slice(1)];
}

const cancelled = (): WatchQueryError => new WatchQueryError({ kind: 'command-exit', retryable: true, code: EXIT_STOP.cancelled, detail: 'cancelled before the next gh call' });

function ensureLive(options: SnapshotOptions): void {
  if (options.signal?.aborted) throw cancelled();
}

async function runCommand(options: SnapshotOptions, argv: readonly string[]): Promise<GhCommandResult> {
  ensureLive(options);
  return options.executor(argv, options.signal);
}

async function runJson(options: SnapshotOptions, argv: readonly string[]): Promise<unknown> {
  const result = await runCommand(options, argv);
  if (result.stop || result.code !== 0) {
    const code = result.stop ? EXIT_STOP[result.stop] : result.code;
    throw new ReaderQueryError({
      kind: 'command-exit', retryable: true, code,
      detail: clip(firstLine(result.stderr) || `gh ${argv.slice(0, 2).join(' ')} exited ${code}${result.stop ? ` (${result.stop})` : ''}`),
    });
  }
  let value: unknown;
  try {
    value = JSON.parse(result.stdout);
  } catch (error) {
    throw new ReaderQueryError({
      kind: 'json-parse', retryable: true,
      detail: clip(`gh ${argv.slice(0, 2).join(' ')}: ${error instanceof Error ? error.message : String(error)}`),
    });
  }
  // A zero exit with a GraphQL errors envelope is not trustworthy data, even
  // when a partial data payload is present.
  if (isRecord(value) && Array.isArray(value.errors) && value.errors.length > 0) {
    const first = value.errors[0];
    const message = isRecord(first) && typeof first.message === 'string' ? first.message : raw(first);
    throw new ReaderQueryError({
      kind: 'missing-key', retryable: true,
      detail: clip(`gh ${argv.slice(0, 2).join(' ')} returned GraphQL errors: ${message}`),
    });
  }
  return value;
}

function graphqlArgs(query: string, target: GhTarget, after: string | null): string[] {
  const argv = ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${target.owner}`, '-f', `repo=${target.repo}`, '-F', `pr=${target.number}`];
  if (after !== null) argv.push('-f', `after=${after}`);
  return argv;
}

interface Facts {
  readonly state: 'OPEN' | 'CLOSED' | 'MERGED';
  readonly isDraft: boolean;
  readonly mergeable: 'mergeable' | 'conflicting' | 'unknown';
  readonly mergeStateStatus: 'clean' | 'unstable' | 'blocked' | 'unknown' | 'behind' | 'dirty' | 'draft' | 'has_hooks' | 'conflicting';
  readonly reviewDecision: 'approved' | 'changes_requested' | 'review_required' | 'none';
  readonly headSha: string;
  readonly headRefName: string;
  readonly baseRefName: string;
  readonly mergedAt: string | null;
}

function parseFacts(value: unknown, target: GhTarget): Facts {
  const object = record(value, 'pull request');
  const drift = (path: string, got: unknown): never => {
    throw new ReaderQueryError({ kind: 'invalid-context', retryable: false, detail: clip(`${path} does not match the explicit target: ${raw(got)}`) });
  };
  if (object.number !== target.number) drift('pull request.number', object.number);
  const url = text(object.url, 'pull request.url');
  const parsedUrl = (() => {
    try {
      return new URL(url);
    } catch {
      return null;
    }
  })();
  const parts = parsedUrl?.pathname.split('/').filter(Boolean) ?? [];
  if (parsedUrl === null || parsedUrl.protocol !== 'https:' || parsedUrl.hostname !== 'github.com' || parsedUrl.port ||
    parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash ||
    parts.length !== 4 || parts[0].toLowerCase() !== target.owner.toLowerCase() ||
    parts[1].toLowerCase() !== target.repo.toLowerCase() || parts[2] !== 'pull' || Number(parts[3]) !== target.number)
    drift('pull request.url', url);
  if (typeof object.isDraft !== 'boolean') missing('pull request.isDraft', object.isDraft);
  const headSha = text(object.headRefOid, 'pull request.headRefOid');
  if (!SHA.test(headSha)) missing('pull request.headRefOid', headSha);
  const state = enumValue(object.state, PR_STATES, 'pull request.state');
  const mergedAt = nullableText(object.mergedAt, 'pull request.mergedAt');
  if (state === 'OPEN' && mergedAt !== null) missing('pull request.mergedAt is null for an open PR', mergedAt);
  if (state === 'MERGED' && (mergedAt === null || !TIMESTAMP.test(mergedAt) || !Number.isFinite(Date.parse(mergedAt))))
    missing('pull request.mergedAt for a merged PR', mergedAt);
  if (state === 'CLOSED' && mergedAt !== null) missing('pull request.mergedAt is null for a closed PR', mergedAt);
  const decision = object.reviewDecision === '' || object.reviewDecision === null
    ? 'none'
    : enumValue(object.reviewDecision, REVIEW_DECISIONS, 'pull request.reviewDecision').toLowerCase();
  return {
    state, isDraft: object.isDraft,
    mergeable: enumValue(object.mergeable, MERGEABLE, 'pull request.mergeable').toLowerCase() as Facts['mergeable'],
    mergeStateStatus: enumValue(object.mergeStateStatus, MERGE_STATES, 'pull request.mergeStateStatus').toLowerCase() as Facts['mergeStateStatus'],
    reviewDecision: decision as Facts['reviewDecision'],
    headSha, headRefName: text(object.headRefName, 'pull request.headRefName'),
    baseRefName: text(object.baseRefName, 'pull request.baseRefName'), mergedAt,
  };
}

/** The pull request head a page reports must equal the head the facts read pinned. */
function pinnedHead(page: unknown, expected: string, phase: string): void {
  const seen = at(page, ['data', 'repository', 'pullRequest', 'headRefOid']);
  if (seen !== expected)
    missing(`${phase} pullRequest.headRefOid matches the observed head`, raw(seen));
}

async function readChecks(options: SnapshotOptions, target: GhTarget, headSha: string): Promise<WatchChecks> {
  // The GraphQL rollup is the only checks source. `gh pr checks` used to run
  // first, but its payload carries no head: between the facts read and the
  // later thread page the head can move B -> A, and a stale same-head thread
  // page would then bind checks read on B to A. Removing the headless call is
  // the fix; no extra query or retry is needed. Every page must succeed and
  // belong to the pinned head, and a partial list is never returned.
  const rollup: CheckRow[] = [];
  let after: string | null = null;
  let pages = 0;
  try {
    do {
      if (++pages > MAX_PAGES) missing('check rollup pagination terminated');
      const value = await runJson(options, graphqlArgs(CHECK_ROLLUP_QUERY, target, after));
      pinnedHead(value, headSha, 'check rollup page');
      const commits = list(at(value, ['data', 'repository', 'pullRequest', 'commits', 'nodes']), 'commits.nodes');
      if (commits.length === 0) {
        // A continuation page without the commit discards every earlier page.
        if (after !== null) missing('check rollup continuation page commits', commits);
        break;
      }
      const commit = record(at(commits[commits.length - 1], ['commit']), 'commit');
      const oid = text(commit.oid, 'commit.oid');
      if (oid !== headSha) missing('check rollup commit.oid matches the observed head', oid);
      if (commit.statusCheckRollup === null) {
        if (after !== null) missing('check rollup continuation page statusCheckRollup', commit.statusCheckRollup);
        break;
      }
      const contexts = record(at(commit, ['statusCheckRollup', 'contexts']), 'contexts');
      const nodes = list(contexts.nodes, 'contexts.nodes');
      for (const [index, node] of nodes.entries()) rollup.push(rollupCheck(node, `contexts.nodes[${index}]`));
      after = endCursor(contexts.pageInfo, 'contexts.pageInfo');
    } while (after !== null);
  } catch (error) {
    return { kind: 'unavailable', failure: failureOf(error) };
  }
  if (rollup.length > 0) return { kind: 'available', source: 'graphql-rollup', checks: [rollup[0], ...rollup.slice(1)] };
  return {
    kind: 'unavailable',
    failure: { kind: 'checks-unavailable', retryable: true, detail: 'the GraphQL check rollup was empty or unreadable' },
  };
}

function failureOf(error: unknown): WatchQueryFailure {
  return error instanceof WatchQueryError ? error.failure
    : { kind: 'missing-key', retryable: true, detail: clip(error instanceof Error ? error.message : String(error)) };
}

async function readThreads(options: SnapshotOptions, target: GhTarget, headSha: string): Promise<Extract<WatchSnapshot, { state: 'open' }>['threads']> {
  const threads: { id: string; resolved: boolean; inScope: boolean }[] = [];
  let after: string | null = null;
  let pages = 0;
  try {
    do {
      if (++pages > MAX_PAGES) missing('review thread pagination terminated');
      const value = await runJson(options, graphqlArgs(REVIEW_THREADS_QUERY, target, after));
      pinnedHead(value, headSha, 'review thread page');
      const reviewThreads = record(at(value, ['data', 'repository', 'pullRequest', 'reviewThreads']), 'reviewThreads');
      for (const [index, node] of list(reviewThreads.nodes, 'reviewThreads.nodes').entries()) {
        const thread = record(node, `reviewThreads.nodes[${index}]`);
        if (typeof thread.isResolved !== 'boolean') missing(`reviewThreads.nodes[${index}].isResolved`, thread.isResolved);
        threads.push({ id: text(thread.id, `reviewThreads.nodes[${index}].id`), resolved: thread.isResolved, inScope: true });
      }
      after = endCursor(reviewThreads.pageInfo, 'reviewThreads.pageInfo');
    } while (after !== null);
  } catch (error) {
    return { kind: 'unavailable', failure: failureOf(error) };
  }
  return { kind: 'available', threads };
}

async function snapshot(target: GhTarget, options: SnapshotOptions): Promise<WatchSnapshot> {
  const facts = parseFacts(await runJson(options, ['pr', 'view', String(target.number), '--repo', repoFlag(target), '--json', PR_VIEW_FIELDS]), target);
  const identity: WatchIdentity = {
    owner: target.owner, repo: target.repo, number: target.number,
    baseRefName: facts.baseRefName, headRefName: facts.headRefName, headSha: facts.headSha,
  };
  // parseFacts guarantees mergedAt is a real timestamp only for MERGED and null otherwise.
  if (facts.state === 'MERGED') return { state: 'merged', identity, mergedAt: facts.mergedAt as string };
  if (facts.state === 'CLOSED') return { state: 'closed', identity, mergedAt: null };
  // Each surface is bound to the facts head on its own pages, so a thread
  // failure never changes what the checks read established and vice versa.
  const checks = await readChecks(options, target, facts.headSha);
  const threads = await readThreads(options, target, facts.headSha);
  return {
    state: 'open', identity, mergeable: facts.mergeable, mergeStateStatus: facts.mergeStateStatus,
    reviewDecision: facts.reviewDecision, reviewRequired: options.reviewRequired, isDraft: facts.isDraft, checks, threads,
  };
}
