/**
 * PR comments for the watch. Issue comments and review-line comments are read with `since` from a per-endpoint cursor;
 * reviews are read whole (the API has no `since` for them). Every page is read, so nothing hides behind the first 100.
 * The daemon keeps the keys it has handled, so an edit of an already handled comment does not wake the session.
 */

import { createHash } from 'node:crypto';
import type { GhRunner } from './gh.js';
import type { PrWatchEvent } from './transitions.js';

/** One comment or review. `key` is the anchor GitHub gives it (issuecomment-<id>, discussion_r<id>, pullrequestreview-<id>). */
export interface PrComment {
  readonly key: string;
  readonly login: string;
  readonly body: string;
  readonly updatedAt: string;
  /** The review state for a review (APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED); undefined for a comment. */
  readonly state?: string;
}

/** Where the next `since` read of each endpoint starts (ISO time). */
export interface CommentCursors {
  readonly issues?: string;
  readonly pulls?: string;
}

export interface CommentRead {
  readonly comments: PrComment[];
  readonly cursors: CommentCursors;
}

export interface PrLocation {
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
}

const PAGE_SIZE = 100;
const EVENT_LIMIT = 10;
const DIGEST_CHARS = 6000;
const LINE_CHARS = 200;
const TAIL_RESERVE_CHARS = 40;
const MIN_PAUSE_MS = 10 * 60_000;
/** A cursor starts this long before the newest comment its endpoint returned, so a comment written during a read is read again (keys drop the repeat). */
const CURSOR_OVERLAP_MS = 60_000;
const ANCHOR = /#(issuecomment-\d+|discussion_r\d+|pullrequestreview-\d+)$/;

interface GitHubRow {
  readonly id: number;
  readonly html_url?: string;
  readonly body?: string | null;
  readonly updated_at?: string;
  readonly submitted_at?: string;
  readonly state?: string;
  readonly user?: { readonly login?: string };
}

/** A pause longer than max(10 minutes, 5 cycles) turns the comments into a digest. */
export function isGapExceeded(lastPollMs: number | undefined, nowMs: number, cycleMs: number): boolean {
  if (lastPollMs === undefined) return false;
  return nowMs - lastPollMs > Math.max(MIN_PAUSE_MS, 5 * cycleMs);
}

function oneLine(text: string, chars: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > chars ? `${flat.slice(0, chars - 3)}...` : flat;
}

function commentLine(comment: PrComment): string {
  const label = comment.state === undefined ? comment.key : `${comment.key}, ${comment.state}`;
  return `- ${comment.login} (${label}): ${oneLine(comment.body, LINE_CHARS)}`;
}

/** Every page of a list endpoint, read with per_page and page. `path` may already carry a query string. */
async function listAll(runner: GhRunner, cwd: string, host: string, path: string): Promise<GitHubRow[]> {
  const rows: GitHubRow[] = [];
  for (let page = 1; ; page += 1) {
    const separator = path.includes('?') ? '&' : '?';
    const result = await runner(['api', '--hostname', host, `${path}${separator}per_page=${PAGE_SIZE}&page=${page}`], { cwd });
    if (result.code !== 0) throw new Error(`gh api ${path} failed: ${result.stderr.trim()}`);
    const batch = JSON.parse(result.stdout) as GitHubRow[];
    rows.push(...batch);
    if (batch.length < PAGE_SIZE) return rows;
  }
}

function toComment(row: GitHubRow, fallbackKind: string): PrComment {
  const anchor = ANCHOR.exec(row.html_url ?? '');
  return {
    key: anchor ? anchor[1] : `${fallbackKind}-${row.id}`,
    login: row.user?.login ?? 'unknown',
    body: row.body ?? '',
    updatedAt: row.updated_at ?? row.submitted_at ?? '',
    state: row.state,
  };
}

/**
 * Comments and reviews of one PR, oldest first, and the cursors for the next read. Issue and review-line comments are
 * limited to those updated after their cursor. Reviews are all returned (the caller keeps the keys it has handled);
 * a pending review is never shown, and an empty review is shown only when it asks for changes.
 */
export async function fetchPrComments(
  pr: PrLocation,
  cursors: CommentCursors,
  runner: GhRunner,
  cwd: string,
): Promise<CommentRead> {
  const base = `repos/${pr.owner}/${pr.repo}/`;
  const query = (cursor: string | undefined): string => (cursor === undefined ? '' : `?since=${encodeURIComponent(cursor)}`);
  const issueRows = await listAll(runner, cwd, pr.host, `${base}issues/${pr.number}/comments${query(cursors.issues)}`);
  const lineRows = await listAll(runner, cwd, pr.host, `${base}pulls/${pr.number}/comments${query(cursors.pulls)}`);
  const reviewRows = await listAll(runner, cwd, pr.host, `${base}pulls/${pr.number}/reviews`);

  const byKey = new Map<string, PrComment>();
  const fresh = (rows: GitHubRow[], cursor: string | undefined, kind: string): void => {
    for (const comment of rows.map((row) => toComment(row, kind))) {
      if (cursor === undefined || comment.updatedAt > cursor) byKey.set(comment.key, comment);
    }
  };
  fresh(issueRows, cursors.issues, 'issuecomment');
  fresh(lineRows, cursors.pulls, 'discussion_r');
  for (const row of reviewRows) {
    if (row.state === 'PENDING') continue;
    if ((row.body ?? '').trim() === '' && row.state !== 'CHANGES_REQUESTED') continue;
    const review = toComment(row, 'pullrequestreview');
    byKey.set(review.key, review);
  }

  const comments = [...byKey.values()].sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : 0));
  return { comments, cursors: { issues: nextCursor(issueRows, cursors.issues), pulls: nextCursor(lineRows, cursors.pulls) } };
}

/**
 * The next `since` of one list endpoint: the newest updated_at it returned, less the overlap. The clock is GitHub's, so a local
 * clock that runs ahead or behind changes nothing. A read that returns nothing keeps the cursor it had.
 */
function nextCursor(rows: readonly GitHubRow[], previous: string | undefined): string | undefined {
  let newest = '';
  for (const row of rows) {
    const at = row.updated_at ?? '';
    if (at > newest) newest = at;
  }
  const newestMs = Date.parse(newest);
  if (Number.isNaN(newestMs)) return previous;
  const candidate = new Date(newestMs - CURSOR_OVERLAP_MS).toISOString();
  return previous === undefined || candidate > previous ? candidate : previous;
}

function digestEvent(number: number, comments: readonly PrComment[]): PrWatchEvent {
  const newestFirst = [...comments].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  const header = `PR #${number} comments digest: ${comments.length} new, newest first`;
  const lines: string[] = [];
  // The room for the omitted-count note is kept back, so the whole digest stays within DIGEST_CHARS.
  const budget = DIGEST_CHARS - TAIL_RESERVE_CHARS;
  let length = header.length;
  for (const comment of newestFirst) {
    const line = commentLine(comment);
    if (length + line.length + 1 > budget) break;
    lines.push(line);
    length += line.length + 1;
  }
  const omitted = comments.length - lines.length;
  const tail = omitted > 0 ? `\n(${omitted} older not shown)` : '';
  const keys = comments.map((comment) => comment.key).join(',');
  return {
    kind: 'comments',
    key: `comment-digest:${number}:${createHash('sha1').update(keys).digest('hex').slice(0, 12)}`,
    summary: `${header}\n${lines.join('\n')}${tail}`,
  };
}

/**
 * Events for one read. Comments whose key is in postedKeys (the session's own, or already handled) are dropped. A long
 * pause, or more comments than EVENT_LIMIT, gives one digest; otherwise one event lists every new comment.
 */
export function commentsEvents(input: {
  readonly number: number;
  readonly comments: readonly PrComment[];
  readonly postedKeys: ReadonlySet<string>;
  readonly gapExceeded: boolean;
}): PrWatchEvent[] {
  const fresh = input.comments.filter((comment) => !input.postedKeys.has(comment.key));
  if (fresh.length === 0) return [];
  if (input.gapExceeded || fresh.length > EVENT_LIMIT) return [digestEvent(input.number, fresh)];
  const lines = fresh.map(commentLine);
  const keys = fresh.map((comment) => comment.key).join(',');
  return [{
    kind: 'comments',
    key: `comments:${input.number}:${createHash('sha1').update(keys).digest('hex').slice(0, 12)}`,
    summary: `PR #${input.number} comments: ${fresh.length} new\n${lines.join('\n')}`,
  }];
}
