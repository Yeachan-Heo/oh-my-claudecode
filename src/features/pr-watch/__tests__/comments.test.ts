import { describe, expect, it } from 'vitest';
import { commentsEvents, isGapExceeded, type PrComment } from '../comments.js';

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
