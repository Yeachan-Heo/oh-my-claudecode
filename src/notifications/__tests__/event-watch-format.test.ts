import { describe, expect, it } from 'vitest';
import { formatNotification } from '../formatter.js';
import { isEventAllowedByVerbosity } from '../config.js';
import type { NotificationPayload } from '../types.js';

function payload(event: NotificationPayload['event'], contextSummary: string): NotificationPayload {
  return {
    event,
    sessionId: 'event-watch',
    message: '',
    timestamp: '2026-12-18T10:00:00.000Z',
    projectName: 'x/y',
    contextSummary,
  } as NotificationPayload;
}

describe('event-watch notification events', () => {
  it('lets every event-watch event through at every verbosity level', () => {
    for (const event of ['git-commit', 'git-branch', 'tmux-stale', 'tmux-keyword', 'github-pr', 'github-run', 'github-status', 'ws-event', 'deploy-drift'] as const) {
      for (const level of ['minimal', 'session', 'agent', 'verbose'] as const) {
        expect(isEventAllowedByVerbosity(level, event)).toBe(true);
      }
    }
  });

  it('formats an event-watch payload with its title, project and detail', () => {
    const text = formatNotification(payload('github-pr', '#7 Add thing MERGED'));
    expect(text).toContain('GitHub pull request');
    expect(text).toContain('x/y');
    expect(text).toContain('#7 Add thing MERGED');
  });
});
