import { describe, expect, it } from 'vitest';
import { commentsEvents, fetchPrComments, isGapExceeded, type PrComment } from '../comments.js';
import type { GhRunner } from '../gh.js';

function comment(id: number, login: string, body = `note ${id}`): PrComment {
  return { key: `issuecomment-${id}`, login, body, updatedAt: new Date(Date.UTC(2026, 11, 19, 10) + id * 1000).toISOString() };
}

describe('commentsEvents', () => {
  it('turns three comments of another login into one event with three entries', () => {
    const events = commentsEvents({
      number: 12,
      comments: [comment(1, 'alice'), comment(2, 'bob'), comment(3, 'carol')],
      postedKeys: new Set(),
      gapExceeded: false,
    });
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe('comments');
    expect(events[0].summary).toContain('PR #12');
    expect(events[0].summary.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(3);
  });

  it('drops comments the session posted itself', () => {
    const events = commentsEvents({
      number: 12,
      comments: [comment(5, 'me')],
      postedKeys: new Set(['issuecomment-5']),
      gapExceeded: false,
    });
    expect(events).toEqual([]);
  });

  it('gives a digest after a long gap even with two comments', () => {
    const events = commentsEvents({
      number: 12,
      comments: [comment(1, 'alice'), comment(2, 'bob')],
      postedKeys: new Set(),
      gapExceeded: true,
    });
    expect(events).toHaveLength(1);
    expect(events[0].key.startsWith('comment-digest:12:')).toBe(true);
  });

  it('drops an edit of a comment already handled', () => {
    const events = commentsEvents({
      number: 12,
      comments: [comment(1, 'alice', 'edited')],
      postedKeys: new Set(['issuecomment-1']),
      gapExceeded: false,
    });
    expect(events).toEqual([]);
  });

  it('collapses a long gap into one digest of at most 6000 characters, newest first', () => {
    const comments = Array.from({ length: 60 }, (_, i) => comment(i + 1, 'alice', 'x'.repeat(400)));
    const events = commentsEvents({ number: 12, comments, postedKeys: new Set(), gapExceeded: true });
    expect(events).toHaveLength(1);
    expect(events[0].key.startsWith('comment-digest:12:')).toBe(true);
    expect(events[0].summary.length).toBeLessThanOrEqual(6000);
    expect(events[0].summary.indexOf('issuecomment-60')).toBeLessThan(events[0].summary.indexOf('issuecomment-59'));
  });
});

describe('isGapExceeded', () => {
  it('compares the pause with the larger of 10 minutes and five cycles', () => {
    const now = 10_000_000;
    expect(isGapExceeded(now - 30 * 60_000, now, 60_000)).toBe(true);
    expect(isGapExceeded(now - 60_000, now, 60_000)).toBe(false);
    expect(isGapExceeded(undefined, now, 60_000)).toBe(false);
  });
});

function iso(second: number): string {
  return new Date(Date.UTC(2026, 11, 19, 10) + second * 1000).toISOString();
}

/** A gh stand-in for the comment lists: serves each list page by page, as GitHub does for per_page and page. */
function pagedRunner(lists: Record<string, Array<Record<string, unknown>>>): GhRunner {
  return async (args) => {
    const [pathname, query = ''] = args[3].split('?');
    const params = new URLSearchParams(query);
    const page = Number(params.get('page') ?? '1');
    const perPage = Number(params.get('per_page') ?? '30');
    const rows = (lists[pathname] ?? []).slice((page - 1) * perPage, page * perPage);
    return { code: 0, stdout: JSON.stringify(rows), stderr: '' };
  };
}

describe('fetchPrComments', () => {
  it('reads every page of both lists, and takes each cursor from its own list', async () => {
    const issues = Array.from({ length: 150 }, (_, index) => ({
      id: index + 1,
      body: `issue ${index + 1}`,
      updated_at: iso(index + 1),
      user: { login: 'alice' },
      html_url: `https://github.com/acme/app/pull/12#issuecomment-${index + 1}`,
    }));
    const reviews = [{ id: 9001, body: 'review', updated_at: iso(500), user: { login: 'bob' }, html_url: 'https://github.com/acme/app/pull/12#discussion_r9001' }];
    const runner = pagedRunner({ 'repos/acme/app/issues/12/comments': issues, 'repos/acme/app/pulls/12/comments': reviews });

    const read = await fetchPrComments({ host: 'github.com', owner: 'acme', repo: 'app', number: 12 }, {}, runner, '/w/app');

    expect(read.comments).toHaveLength(151);
    expect(read.comments.filter((c) => c.key.startsWith('issuecomment-'))).toHaveLength(150);
    expect(read.cursors).toEqual({ issues: iso(90), pulls: iso(440) });
  });
});
