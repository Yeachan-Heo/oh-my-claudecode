import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { Command, Option } from 'commander';
import { readGitStates } from '../../features/event-watch/git.js';
import {
  type SpawnFn,
  eventWatchLogFile,
  isProcessAlive,
  ruleSessionRunning,
  runForeground,
  runningDaemon,
  startBackground,
  stopBackground,
  subscriptionStates,
} from '../../features/event-watch/daemon.js';
import { ruleRunsFile } from '../../features/event-rules/journal.js';
import { readEventWatchConfig } from '../../features/event-watch/config.js';
import { gitStateFile } from '../../features/event-watch/paths.js';
import type { WatchOptions } from '../../features/event-watch/loop.js';
import type { WatchEventName } from '../../features/event-watch/types.js';
import { SERVICE_BUSY_EXIT } from '../../lib/daemon-code.js';
import { getEnabledPlatforms, getNotificationConfig } from '../../notifications/config.js';

export interface EventWatchOptions {
  git: string[];
  interval: string;
  gh?: string;
  ghStatus?: boolean;
  staleMin: string;
  deployDrift?: string;
  foreground?: boolean;
  rulesOnly?: boolean;
}

export interface EventWatchDeps {
  spawn?: SpawnFn;
  /** Returns why gh cannot poll, or undefined when it can. Defaults to `gh auth status`. */
  checkGh?: () => string | undefined;
}

const ACTIONS = ['start', 'stop', 'status'] as const;
const GH_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** How long a rules-only watcher may take to exit after SIGTERM before the start is refused. */
const RULES_ONLY_STOP_MS = 10_000;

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
    .addOption(new Option('--rules-only', 'run only the event rules (set by omc event-rules enable)').hideHelp())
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
  if (options.rulesOnly === true) args.push('--rules-only');
  return args;
}

/** The numeric and owner/repo options. The config file is read only by the actions that run the watcher. */
function flagProblem(options: EventWatchOptions): string | undefined {
  const seconds = Number(options.interval);
  if (!Number.isInteger(seconds) || seconds < 1) return '--interval must be a whole number of seconds, at least 1';
  const minutes = Number(options.staleMin);
  if (!Number.isFinite(minutes) || minutes <= 0) return '--stale-min must be a positive number of minutes';
  if (options.gh !== undefined && !GH_SLUG.test(options.gh)) return '--gh must be owner/repo';
  if (options.rulesOnly === true && (options.git.length > 0 || options.gh !== undefined || options.ghStatus === true || options.deployDrift !== undefined)) {
    return '--rules-only runs no watcher: drop --git, --gh, --gh-status and --deploy-drift';
  }
  return undefined;
}

function watchOptions(options: EventWatchOptions): WatchOptions | string {
  if (options.rulesOnly === true) {
    return {
      gitRepos: [],
      intervalMs: Number(options.interval) * 1000,
      staleMs: Number(options.staleMin) * 60_000,
      keywords: [],
      tmux: false,
      rulesOnly: true,
    };
  }
  let config: ReturnType<typeof readEventWatchConfig>;
  try {
    config = readEventWatchConfig();
  } catch (error) {
    return `invalid eventWatch settings in .omc-config.json: ${error instanceof Error ? error.message : String(error)}`;
  }
  return {
    gitRepos: options.git.length > 0 ? options.git : [process.cwd()],
    intervalMs: Number(options.interval) * 1000,
    staleMs: Number(options.staleMin) * 60_000,
    keywords: config.tmuxKeywords,
    subscriptions: config.subscriptions,
    github: options.gh,
    githubStatus: options.ghStatus === true,
    deployCheckout: options.deployDrift,
  };
}

/** Local checks run with a timeout, so a hung process cannot block the command. */
const LOCAL_CHECK_TIMEOUT_MS = 10_000;

function isGitRepository(path: string): boolean {
  return spawnSync('git', ['-C', path, 'rev-parse', '--git-dir'], {
    stdio: 'ignore',
    windowsHide: true,
    timeout: LOCAL_CHECK_TIMEOUT_MS,
  }).status === 0;
}

/**
 * gh must be installed and have a login token. `gh auth token` reads the token locally, so a network outage
 * does not fail the check. Only a missing gh or a missing token is fatal; a timeout is left to the first poll.
 */
export function checkGh(): string | undefined {
  const result = spawnSync('gh', ['auth', 'token'], {
    stdio: 'ignore',
    windowsHide: true,
    timeout: LOCAL_CHECK_TIMEOUT_MS,
  });
  if (result.error !== undefined) {
    return (result.error as NodeJS.ErrnoException).code === 'ENOENT'
      ? 'gh is not installed or not on PATH (--gh needs the gh CLI)'
      : undefined;
  }
  if (result.status === null || result.status === 0) return undefined;
  return 'gh is not logged in: run gh auth login (--gh needs it)';
}

/** Every event the watcher can send. The record type makes a missing or unknown event a compile error. */
const WATCH_EVENTS: Record<WatchEventName, true> = {
  'git-commit': true,
  'git-branch': true,
  'tmux-stale': true,
  'tmux-keyword': true,
  'github-pr': true,
  'github-run': true,
  'github-status': true,
  'ws-event': true,
  'deploy-drift': true,
};

/**
 * Why no event could reach a platform, or undefined when at least one can. A platform switch alone is not
 * enough: the platform also needs its entry in .omc-config.json. OMC_NOTIFY=0 suppresses every notification.
 */
function notificationProblem(): string | undefined {
  if (process.env.OMC_NOTIFY === '0') {
    return 'OMC_NOTIFY=0 suppresses every notification (set by omc --notify false): unset it before starting';
  }
  const config = getNotificationConfig();
  if (config === null || config.enabled !== true) {
    return 'notifications are not enabled: set "enabled": true under "notifications" in .omc-config.json';
  }
  const reachable = (Object.keys(WATCH_EVENTS) as WatchEventName[]).some(
    (event) => getEnabledPlatforms(config, event).length > 0,
  );
  return reachable
    ? undefined
    : 'no event-watch event reaches a notification platform: set a platform switch (OMC_TELEGRAM=1, OMC_DISCORD=1, OMC_SLACK=1, OMC_FEISHU=1 or OMC_WEBHOOK=1) and enable that platform in "notifications" in .omc-config.json';
}

/** What stops a run before any process is detached. A rules-only run needs only gh. */
function runProblem(options: EventWatchOptions, watch: WatchOptions, deps: EventWatchDeps): string | undefined {
  if (options.rulesOnly === true) return (deps.checkGh ?? checkGh)();
  const notRepo = watch.gitRepos.find((repo) => !isGitRepository(repo));
  if (notRepo !== undefined) return `${notRepo} is not a git repository; pass --git <path> to a repository`;
  if (options.gh !== undefined) {
    const ghProblem = (deps.checkGh ?? checkGh)();
    if (ghProblem !== undefined) return ghProblem;
  }
  return notificationProblem();
}

/** Why a rules-only watcher stays in place. `sessionRunning` is true only when a rule session is the cause. */
interface RulesOnlyRefusal {
  message: string;
  sessionRunning: boolean;
}

/**
 * A full watcher replaces a rules-only one: the rules-only process is stopped first and must exit within 10 s.
 * Refused while any rule session runs, including one an earlier watcher left open and this one took over, and a copy in
 * progress, and while the runs file cannot be read. Returns the refusal, or undefined when the way is clear.
 */
async function stopRulesOnlyWatcher(): Promise<RulesOnlyRefusal | undefined> {
  const running = runningDaemon();
  if (running?.rules !== 'only') return undefined;
  let sessionRunning: boolean;
  try {
    sessionRunning = ruleSessionRunning();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      message: `cannot read ${ruleRunsFile()}: ${reason}; the rules-only watcher (pid ${running.pid}) keeps running and no full watcher starts. Make the file readable, or stop the watcher with: omc event-watch stop`,
      sessionRunning: false,
    };
  }
  if (sessionRunning) {
    return { message: 'A rule session is running. Try again when it ends.', sessionRunning: true };
  }
  try {
    stopBackground();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A stop that killed the watcher and then failed to write its rows still leaves a dead process, and the start goes on.
    if (isProcessAlive(running.pid)) return { message, sessionRunning: false };
    console.error(message);
    return undefined;
  }
  const deadline = Date.now() + RULES_ONLY_STOP_MS;
  while (isProcessAlive(running.pid)) {
    if (Date.now() >= deadline) {
      return { message: `the rules-only watcher (pid ${running.pid}) did not stop within 10 s`, sessionRunning: false };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return undefined;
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
  const flags = flagProblem(options);
  if (flags !== undefined) {
    console.error(flags);
    return 1;
  }

  if (action === 'stop') {
    try {
      console.log(stopBackground() === 'stopped' ? 'event-watch stopped' : 'event-watch is not running');
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 1;
    }
    return 0;
  }
  if (action === 'status') {
    const running = runningDaemon();
    console.log(running !== null ? `event-watch running (pid ${running.pid})` : 'event-watch is not running');
    console.log(`  log: ${eventWatchLogFile()}`);
    if (running !== null) {
      for (const [name, state] of Object.entries(subscriptionStates())) {
        console.log(`  subscription ${name}: ${state}`);
      }
    }
    for (const repo of readGitStates(gitStateFile())) {
      console.log(`  ${repo.repo}: branch ${repo.branch}, ${repo.dirtyFiles} changed files`);
    }
    return 0;
  }

  const watch = watchOptions(options);
  if (typeof watch === 'string') {
    console.error(watch);
    return 1;
  }
  const problem = runProblem(options, watch, deps);
  if (problem !== undefined) {
    console.error(problem);
    return 1;
  }

  // Every way that starts a full watcher, detached or in the foreground, replaces a rules-only one first.
  if (options.rulesOnly !== true) {
    const refusal = await stopRulesOnlyWatcher();
    if (refusal !== undefined) {
      console.error(refusal.message);
      // Under the service a running rule session is a wait, not a failure: the service retries without counting it.
      return refusal.sessionRunning && process.env.OMC_SERVICE === '1' ? SERVICE_BUSY_EXIT : 1;
    }
  }
  if (action === 'start' && options.foreground !== true) {
    const started = startBackground(
      [process.argv[1] ?? '', 'event-watch', '--foreground', ...optionArgs(options)],
      deps.spawn,
      { rules: options.rulesOnly === true ? 'only' : 'with-watch' },
    );
    console.log(
      started.status === 'started'
        ? `event-watch started (pid ${started.pid}); log: ${eventWatchLogFile()}`
        : `event-watch is already running (pid ${started.pid})`,
    );
    return 0;
  }
  return runForeground(watch);
}
