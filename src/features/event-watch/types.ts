import type { NotificationEvent } from '../../notifications/types.js';

/** Notification events sent by `omc event-watch`. */
export type WatchEventName = Extract<
  NotificationEvent,
  | 'git-commit'
  | 'git-branch'
  | 'tmux-stale'
  | 'tmux-keyword'
  | 'github-pr'
  | 'github-run'
  | 'github-status'
  | 'ws-event'
  | 'deploy-drift'
>;

export interface WatchEvent {
  event: WatchEventName;
  /** Same transition, same id: an id that was already sent is not sent again, by any process. */
  eventId: string;
  projectName: string;
  /** Human-readable detail; redacted before it leaves the process. */
  detail: string;
}

/** A collector failure that ends the watcher with an error (for example gh is not logged in). */
export class FatalWatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FatalWatchError';
  }
}
