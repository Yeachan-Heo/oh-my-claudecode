import { resolve } from 'node:path';
import { emitWatchEvent, type NotifyLike } from './emit.js';
import { observeGitRepos } from './git.js';
import { gitStateFile } from './paths.js';
import { FatalWatchError, type WatchEvent } from './types.js';

export interface WatchOptions {
  /** Repositories polled for new commits and branch changes. */
  gitRepos: readonly string[];
  /** Polling interval of the git observer. */
  intervalMs: number;
  /** A tmux pane whose tail is unchanged this long is reported as tmux-stale. */
  staleMs: number;
  /** Words that report a new tmux tail line. */
  keywords: readonly string[];
}

export interface WatchDeps {
  /** Notification sink; defaults to the real `notify`. */
  notify?: NotifyLike;
  /** Diagnostic lines for failed collector runs. */
  log?: (line: string) => void;
}

export interface Watcher {
  /** Runs every collector whose interval has passed at `now`. A FatalWatchError is rethrown. */
  tick(now?: number): Promise<void>;
  close(): Promise<void>;
}

interface Collector {
  name: string;
  everyMs: number;
  nextDueMs: number;
  run(): Promise<void>;
}

/** Builds the watcher. Collectors run in the order they were added, one at a time. */
export function createWatcher(options: WatchOptions, deps: WatchDeps = {}): Watcher {
  const emit = (event: WatchEvent): Promise<boolean> => emitWatchEvent(event, deps.notify);
  const log = deps.log ?? ((line: string) => console.error(line));
  const collectors: Collector[] = [];
  const closers: Array<() => Promise<void> | void> = [];

  if (options.gitRepos.length > 0) {
    const repos = options.gitRepos.map((repo) => resolve(repo));
    collectors.push({
      name: 'git',
      everyMs: options.intervalMs,
      nextDueMs: 0,
      run: () => observeGitRepos(repos, gitStateFile(), emit),
    });
  }

  return {
    async tick(now: number = Date.now()): Promise<void> {
      for (const collector of collectors) {
        if (collector.nextDueMs > now) continue;
        collector.nextDueMs = now + collector.everyMs;
        try {
          await collector.run();
        } catch (error) {
          if (error instanceof FatalWatchError) throw error;
          log(`[event-watch] ${collector.name}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    },
    async close(): Promise<void> {
      for (const close of closers) await close();
    },
  };
}
