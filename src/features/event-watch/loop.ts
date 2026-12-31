import { resolve } from 'node:path';
import { createRuleRunner } from '../event-rules/run.js';
import { emitWatchEvent, type EmitOutcome, type NotifyLike } from './emit.js';
import type { SubscriptionConfig } from './config.js';
import { observeGitRepos } from './git.js';
import { DEPLOY_DRIFT_POLL_MS, observeDeployDrift } from './deploy-drift.js';
import { GITHUB_POLL_MS, createGithubState, observeGithub, type GhExec } from './github.js';
import { GITHUB_STATUS_POLL_MS, createStatusState, observeGithubStatus } from './statuspage.js';
import { gitStateFile } from './paths.js';
import { createTmuxState, observeTmuxPanes, sampleTmuxPanes, type PaneSample } from './tmux.js';
import { startSubscription, type WsSubscription } from './websocket.js';
import { FatalWatchError, type WatchEvent } from './types.js';

export interface WatchOptions {
  /** Repositories polled for new commits and branch changes. */
  gitRepos: readonly string[];
  /** Polling interval of the git and tmux observers. */
  intervalMs: number;
  /** A tmux pane whose tail is unchanged this long is reported as tmux-stale. */
  staleMs: number;
  /** Words that report a new tmux tail line. */
  keywords: readonly string[];
  /** owner/repo polled with the gh CLI for pull requests and workflow runs. */
  github?: string;
  /** Poll the public GitHub status page for the Actions component. */
  githubStatus?: boolean;
  /** Websocket subscriptions from `eventWatch.subscriptions`. */
  subscriptions?: readonly SubscriptionConfig[];
  /** Checkout compared with the cached plugin for deploy drift. */
  deployCheckout?: string;
  /** Polls tmux panes. Defaults to true; the rules-only watcher turns it off. */
  tmux?: boolean;
  /** Set by `event-watch --rules-only`: the process runs only the event rules. */
  rulesOnly?: boolean;
}

/** The event rules runner: each tick reads the rules file and starts the sessions that are due. */
export interface RuleRunnerLike {
  tick(): Promise<void>;
  close(): Promise<void>;
}

export interface WatchDeps {
  /** Notification sink; defaults to the real `notify`. */
  notify?: NotifyLike;
  /** Pane sampler; defaults to the tmux server. Returns null when tmux is not available. */
  panes?: () => PaneSample[] | null;
  /** HTTP client for the status page; defaults to the global fetch. */
  fetchFn?: typeof fetch;
  /** gh runner for pull requests and workflow runs; defaults to the gh CLI. */
  ghExec?: GhExec;
  /** Diagnostic lines for failed collector runs. */
  log?: (line: string) => void;
  /** Event rules runner; defaults to the real one. reopen() uses it again after close(). */
  rules?: RuleRunnerLike;
}

/** How often the event rules file is read. */
const RULES_POLL_MS = 60_000;

export interface Watcher {
  /** Runs every collector whose interval has passed at `now`. A FatalWatchError is rethrown. */
  tick(now?: number): Promise<void>;
  /**
   * Closes the websocket subscriptions and the event rules runner, which stops the sessions it still runs. The collectors
   * keep their state.
   */
  close(): Promise<void>;
  /** Opens the websocket subscriptions and a new event rules runner again after `close`. The collectors keep their state. */
  reopen(): void;
}

interface Collector {
  name: string;
  everyMs: number;
  nextDueMs: number;
  run(nowMs: number): Promise<void>;
}

/** Builds the watcher. Collectors run in the order they were added, one at a time. */
export function createWatcher(options: WatchOptions, deps: WatchDeps = {}): Watcher {
  const emit = (event: WatchEvent): Promise<EmitOutcome> => emitWatchEvent(event, deps.notify);
  const log = deps.log ?? ((line: string) => console.error(line));
  const collectors: Collector[] = [];
  let subscriptions: WsSubscription[] = [];
  let subscriptionsOpen = false;
  const openSubscriptions = (): void => {
    if (subscriptionsOpen) return;
    subscriptionsOpen = true;
    for (const subscription of options.subscriptions ?? []) {
      subscriptions.push(startSubscription(subscription, { env: process.env, emit, log }));
    }
  };
  // Null while closed: a closed runner is not ticked. reopen() makes a new one with the same dependencies.
  let rules: RuleRunnerLike | null = null;
  const openRules = (): void => {
    if (rules === null) rules = deps.rules ?? createRuleRunner({ log });
  };

  if (options.gitRepos.length > 0) {
    const repos = options.gitRepos.map((repo) => resolve(repo));
    collectors.push({
      name: 'git',
      everyMs: options.intervalMs,
      nextDueMs: 0,
      run: () => observeGitRepos(repos, gitStateFile(), emit),
    });
  }

  if (options.tmux !== false) {
    const tmuxState = createTmuxState();
    const samplePanes = deps.panes ?? sampleTmuxPanes;
    collectors.push({
      name: 'tmux',
      everyMs: options.intervalMs,
      nextDueMs: 0,
      run: async (nowMs) => {
        const panes = samplePanes();
        if (panes === null) return;
        await observeTmuxPanes(tmuxState, panes, nowMs, { staleMs: options.staleMs, keywords: options.keywords }, emit);
      },
    });
  }

  if (options.github !== undefined) {
    const repo = options.github;
    const githubState = createGithubState();
    collectors.push({
      name: 'github',
      everyMs: GITHUB_POLL_MS,
      nextDueMs: 0,
      run: () => observeGithub(repo, githubState, emit, deps.ghExec),
    });
  }

  if (options.githubStatus === true) {
    const statusState = createStatusState();
    collectors.push({
      name: 'github-status',
      everyMs: GITHUB_STATUS_POLL_MS,
      nextDueMs: 0,
      run: () => observeGithubStatus(statusState, emit, deps.fetchFn),
    });
  }

  if (options.deployCheckout !== undefined) {
    const checkout = resolve(options.deployCheckout);
    collectors.push({
      name: 'deploy-drift',
      everyMs: DEPLOY_DRIFT_POLL_MS,
      nextDueMs: 0,
      run: () => observeDeployDrift(checkout, emit),
    });
  }

  collectors.push({
    name: 'rules',
    everyMs: RULES_POLL_MS,
    nextDueMs: 0,
    run: async () => {
      await rules?.tick();
    },
  });

  openSubscriptions();
  openRules();

  return {
    async tick(now: number = Date.now()): Promise<void> {
      for (const collector of collectors) {
        if (collector.nextDueMs > now) continue;
        collector.nextDueMs = now + collector.everyMs;
        try {
          await collector.run(now);
        } catch (error) {
          if (error instanceof FatalWatchError) throw error;
          log(`[event-watch] ${collector.name}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    },
    async close(): Promise<void> {
      subscriptionsOpen = false;
      const closing = subscriptions;
      subscriptions = [];
      for (const subscription of closing) subscription.close();
      const closingRules = rules;
      rules = null;
      await closingRules?.close();
    },
    reopen(): void {
      openSubscriptions();
      openRules();
    },
  };
}
