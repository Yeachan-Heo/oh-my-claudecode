/**
 * PR comments for the watch: reads the issue and review comments newer than a cursor, and turns them into one event per
 * cycle. After a long pause, or when there are more comments than one event carries, they become one digest instead.
 */
import { createHash } from 'node:crypto';
const PAGE_SIZE = 100;
const EVENT_LIMIT = 10;
const DIGEST_CHARS = 6000;
const LINE_CHARS = 200;
const TAIL_RESERVE_CHARS = 40;
const MIN_PAUSE_MS = 10 * 60_000;
const ANCHOR = /#(issuecomment-\d+|discussion_r\d+)$/;
/** A pause longer than max(10 minutes, 5 cycles) turns the comments into a digest. */
export function isGapExceeded(lastPollMs, nowMs, cycleMs) {
    if (lastPollMs === undefined)
        return false;
    return nowMs - lastPollMs > Math.max(MIN_PAUSE_MS, 5 * cycleMs);
}
function oneLine(text, chars) {
    const flat = text.replace(/\s+/g, ' ').trim();
    return flat.length > chars ? `${flat.slice(0, chars - 3)}...` : flat;
}
async function listComments(runner, cwd, path, fallbackKind) {
    const result = await runner(['api', path], { cwd });
    if (result.code !== 0)
        throw new Error(`gh api ${path} failed: ${result.stderr.trim()}`);
    const rows = JSON.parse(result.stdout);
    return rows.map((row) => {
        const anchor = ANCHOR.exec(row.html_url ?? '');
        return {
            key: anchor ? anchor[1] : `${fallbackKind}-${row.id}`,
            login: row.user?.login ?? 'unknown',
            body: row.body ?? '',
            updatedAt: row.updated_at,
        };
    });
}
/** Every page of one comment list, read until a short page. The cursor may only move past comments that were all read. */
async function listAllComments(runner, cwd, path, fallbackKind) {
    const comments = [];
    for (let page = 1;; page += 1) {
        const batch = await listComments(runner, cwd, `${path}&page=${page}`, fallbackKind);
        comments.push(...batch);
        if (batch.length < PAGE_SIZE)
            return comments;
    }
}
/**
 * Comments of a PR updated after the cursor (ISO time), oldest first. Both the conversation and the review comments are read,
 * every page of each; a comment listed twice is kept once.
 */
export async function fetchPrComments(owner, repo, number, cursor, runner, cwd) {
    const since = cursor === undefined ? '' : `&since=${encodeURIComponent(cursor)}`;
    const issues = await listAllComments(runner, cwd, `repos/${owner}/${repo}/issues/${number}/comments?per_page=${PAGE_SIZE}${since}`, 'issuecomment');
    const reviews = await listAllComments(runner, cwd, `repos/${owner}/${repo}/pulls/${number}/comments?per_page=${PAGE_SIZE}${since}`, 'discussion_r');
    const byKey = new Map();
    for (const comment of [...issues, ...reviews])
        byKey.set(comment.key, comment);
    return [...byKey.values()]
        .filter((comment) => cursor === undefined || comment.updatedAt > cursor)
        .sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : 0));
}
/** The newest update time among the comments, or undefined when there are none. */
export function newestUpdate(comments) {
    return comments.reduce((newest, comment) => (newest === undefined || comment.updatedAt > newest ? comment.updatedAt : newest), undefined);
}
function digestEvent(number, comments) {
    const newestFirst = [...comments].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    const header = `PR #${number} comments digest: ${comments.length} new, newest first`;
    const lines = [];
    // The room for the omitted-count note is kept back, so the whole digest stays within DIGEST_CHARS.
    const budget = DIGEST_CHARS - TAIL_RESERVE_CHARS;
    let length = header.length;
    for (const comment of newestFirst) {
        const line = `- ${comment.login} (${comment.key}): ${oneLine(comment.body, LINE_CHARS)}`;
        if (length + line.length + 1 > budget)
            break;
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
 * Events for one read. Comments the session posted itself (postedKeys) are dropped. A long pause, or more comments than
 * EVENT_LIMIT, gives one digest; otherwise one event lists every new comment.
 */
export function commentsEvents(input) {
    const fresh = input.comments.filter((comment) => !input.postedKeys.has(comment.key));
    if (fresh.length === 0)
        return [];
    if (input.gapExceeded || fresh.length > EVENT_LIMIT)
        return [digestEvent(input.number, fresh)];
    const lines = fresh.map((comment) => `- ${comment.login} (${comment.key}): ${oneLine(comment.body, LINE_CHARS)}`);
    const keys = fresh.map((comment) => comment.key).join(',');
    return [{
            kind: 'comments',
            key: `comments:${input.number}:${createHash('sha1').update(keys).digest('hex').slice(0, 12)}`,
            summary: `PR #${input.number} comments: ${fresh.length} new\n${lines.join('\n')}`,
        }];
}
