import { resolve } from 'node:path';
import { Command } from 'commander';
import { readGitStates } from '../../features/event-watch/git.js';
import {
  type SpawnFn,
  runForeground,
  runningDaemon,
  startBackground,
  stopBackground,
} from '../../features/event-watch/daemon.js';
import { readEventWatchConfig } from '../../features/event-watch/config.js';
import { gitStateFile } from '../../features/event-watch/paths.js';
import type { WatchOptions } from '../../features/event-watch/loop.js';

export interface EventWatchOptions {
  git: string[];
  interval: string;
  gh?: string;
  ghStatus?: boolean;
  staleMin: string;
  deployDrift?: string;
  foreground?: boolean;
}

export interface EventWatchDeps {
  spawn?: SpawnFn;
}

const ACTIONS = ['start', 'stop', 'status'] as const;
const GH_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/**
 * `omc event-watch` command. Off unless OMC_EVENT_WATCH=1. With no action the
 * watcher runs in the foreground; `start` detaches it unless --foreground is given.
 */
export function eventWatchCommand(): Command {
  return new Command('event-watch')
    .description('Send events from git, tmux, GitHub and websocket subscriptions (requires OMC_EVENT_WATCH=1)')
    .argument('[action]', 'start, stop or status; with no action the watcher runs in the foreground')
    .option('--git <repo>', 'git repository to watch (repeatable; default: the current directory)', collect, [])
    .option('--interval <seconds>', 'polling interval for git and tmux', '15')
    .option('--gh <owner/repo>', 'GitHub repository to poll with the gh CLI (pull requests and workflow runs)')
    .option('--gh-status', 'poll the public GitHub status page every five minutes')
    .option('--stale-min <minutes>', 'minutes a tmux pane must stay unchanged before tmux-stale', '10')
    .option('--deploy-drift <checkout>', 'checkout to compare with the cached plugin every five minutes')
    .option('--foreground', 'run in the foreground (with start)')
    .action(async (action: string | undefined, options: EventWatchOptions) => {
      process.exitCode = await runEventWatch(action, options);
    });
}

function optionArgs(options: EventWatchOptions): string[] {
  const args: string[] = [];
  for (const repo of options.git) args.push('--git', resolve(repo));
  args.push('--interval', options.interval, '--stale-min', options.staleMin);
  if (options.gh !== undefined) args.push('--gh', options.gh);
  if (options.ghStatus === true) args.push('--gh-status');
  if (options.deployDrift !== undefined) args.push('--deploy-drift', resolve(options.deployDrift));
  return args;
}

function parseWatchOptions(options: EventWatchOptions): WatchOptions | string {
  const seconds = Number(options.interval);
  if (!Number.isInteger(seconds) || seconds < 1) return '--interval must be a whole number of seconds, at least 1';
  const minutes = Number(options.staleMin);
  if (!Number.isFinite(minutes) || minutes <= 0) return '--stale-min must be a positive number of minutes';
  if (options.gh !== undefined && !GH_SLUG.test(options.gh)) return '--gh must be owner/repo';
  let config: ReturnType<typeof readEventWatchConfig>;
  try {
    config = readEventWatchConfig();
  } catch (error) {
    return `invalid eventWatch settings in .omc-config.json: ${error instanceof Error ? error.message : String(error)}`;
  }
  return {
    gitRepos: options.git.length > 0 ? options.git : [process.cwd()],
    intervalMs: seconds * 1000,
    staleMs: minutes * 60_000,
    keywords: config.tmuxKeywords,
    subscriptions: config.subscriptions,
    github: options.gh,
    githubStatus: options.ghStatus === true,
    deployCheckout: options.deployDrift,
  };
}

/** Runs one `omc event-watch` action and returns the process exit code. */
export async function runEventWatch(
  action: string | undefined,
  options: EventWatchOptions,
  deps: EventWatchDeps = {},
): Promise<number> {
  if (process.env.OMC_EVENT_WATCH !== '1') {
    console.error('omc event-watch is off: set OMC_EVENT_WATCH=1 to enable it');
    return 1;
  }
  if (action !== undefined && !(ACTIONS as readonly string[]).includes(action)) {
    console.error(`unknown action "${action}": use start, stop or status`);
    return 1;
  }
  const watch = parseWatchOptions(options);
  if (typeof watch === 'string') {
    console.error(watch);
    return 1;
  }

  if (action === 'stop') {
    console.log(stopBackground() === 'stopped' ? 'event-watch stopped' : 'event-watch is not running');
    return 0;
  }
  if (action === 'status') {
    const running = runningDaemon();
    console.log(running !== null ? `event-watch running (pid ${running.pid})` : 'event-watch is not running');
    for (const repo of readGitStates(gitStateFile())) {
      console.log(`  ${repo.repo}: branch ${repo.branch}, ${repo.dirtyFiles} changed files`);
    }
    return 0;
  }
  if (action === 'start' && options.foreground !== true) {
    const started = startBackground([process.argv[1] ?? '', 'event-watch', '--foreground', ...optionArgs(options)], deps.spawn);
    console.log(started.status === 'started' ? `event-watch started (pid ${started.pid})` : `event-watch is already running (pid ${started.pid})`);
    return 0;
  }
  return runForeground(watch);
}
