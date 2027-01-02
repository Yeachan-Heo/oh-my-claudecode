import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { Command } from 'commander';
import {
  eventWatchLogFile,
  ruleSessionRunning,
  runningDaemon,
  type SpawnFn,
  startBackground,
  stopBackground,
} from '../../features/event-watch/daemon.js';
import { createEventsState, readRepoEvents } from '../../features/event-rules/github-events.js';
import { peekMessages, removeRuleMessages, sessionListening } from '../../features/event-rules/inbox.js';
import { RUN_OPEN_LIMIT_MS, type RuleRow, type RuleRun, type RuleState, createJournal, foldRows, ruleRunsFile, runsToday } from '../../features/event-rules/journal.js';
import { mismatch } from '../../features/event-rules/match.js';
import { type RuleStatus, ruleStatusFile } from '../../features/event-rules/repo-status.js';
import { ruleRunOutputFile } from '../../features/event-rules/run.js';
import {
  addRule,
  disableRule,
  enableRule,
  eventRulesFile,
  listRules,
  removeRule,
  type NewRule,
} from '../../features/event-rules/rules.js';
import type { EventRule, RepoEvent, RuleEvent } from '../../features/event-rules/types.js';
import { githubRepoOf } from '../../features/memory-bundle/git-transport.js';
import { type GhRunner, runGh } from '../../features/pr-watch/gh.js';
import { terminalText } from '../../lib/terminal-text.js';
import { validateSessionId } from '../../lib/worktree-paths.js';
import { resolveWakeClaude } from './cron-wake.js';
import { checkGh } from './event-watch.js';

const EVENTS: readonly RuleEvent[] = ['pr-merged', 'ci-passed', 'ci-failed', 'issue-opened'];
const ENV_GATED: ReadonlySet<EventRulesAction> = new Set<EventRulesAction>(['add', 'test', 'enable']);
const SESSION_ENV = 'CLAUDE_CODE_SESSION_ID';
const CLAUDE_MISSING = 'no usable claude binary (set OMC_PROVIDER_CLAUDE_BIN or profile.claudeBinary)';
const DEFAULT_RUNS_PER_DAY = 10;
const LOCAL_GIT_TIMEOUT_MS = 10_000;
const GH_HINT = / \(--gh needs [^)]*\)$/;
const WHOLE_NUMBER = /^-?\d+$/;
const DECIMAL_NUMBER = /^-?\d+(\.\d+)?$/;
/** Flag that names the field a rules.ts message is about. The first match wins. */
const RULE_FLAGS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^invalid repo\b/, '--repo'],
  [/^pr\b/, '--pr'],
  [/^label\b/, '--label'],
  [/^branch\b/, '--branch'],
  [/^maxRunsPerDay\b/, '--max-runs-per-day'],
  [/^maxUsd\b/, '--max-usd'],
  [/^(commands? |at most \d+ commands)/, '--allow-command'],
];

export type EventRulesAction = 'add' | 'test' | 'enable' | 'list' | 'disable' | 'remove' | 'runs';

export interface AddOptions {
  repo: string;
  on: string;
  prompt?: string;
  promptFile?: string;
  session?: string;
  new?: boolean;
  pr?: string;
  author?: string;
  label?: string;
  branch?: string;
  title?: string;
  cwd?: string;
  access?: string;
  allowCommand: string[];
  maxUsd?: string;
  model?: string;
  maxRunsPerDay?: string;
}

export type EventRulesRequest =
  | { action: 'add'; name: string; options: AddOptions }
  | { action: 'test' | 'enable' | 'disable' | 'remove'; name: string }
  | { action: 'runs'; name?: string }
  | { action: 'list' };

/** One line of `runs` with its time: a rule run, or an event that expired, a message that was not written, or a read gap or truncation of a repository. */
type RunEntry =
  | { at: number; kind: 'run'; run: RuleRun }
  | { at: number; kind: 'expired'; row: Extract<RuleRow, { type: 'expired' }> }
  | { at: number; kind: 'gap'; row: Extract<RuleRow, { type: 'gap' }> }
  | { at: number; kind: 'truncated'; row: Extract<RuleRow, { type: 'truncated' }> }
  | { at: number; kind: 'undelivered'; row: Extract<RuleRow, { type: 'undelivered' }> };

/** `runs` shows at most this many entries, the newest last. */
const RUNS_SHOWN = 20;

export interface EventRulesDeps {
  /** The rules file. Defaults to the rules file of the global OMC state. */
  file?: string;
  /** Environment for OMC_EVENT_WATCH and CLAUDE_CODE_SESSION_ID. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** The platform whose shell syntax the printed commands follow. Defaults to process.platform. */
  platform?: NodeJS.Platform;
  gh?: GhRunner;
  /** Returns why gh cannot read GitHub, or undefined when it can. */
  checkGh?: () => string | undefined;
  /** The claude binary a new session runs. */
  claude?: () => string | null;
  /** Time source for the event reads, in ms since the epoch. */
  now?: () => number;
  /** Starts the background watcher. Defaults to a detached `omc event-watch --foreground`. */
  spawn?: SpawnFn;
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/** `omc event-rules`: saves rules for GitHub events and shows which recent events they match. */
export function eventRulesCommand(): Command {
  const command = new Command('event-rules')
    .description('Save rules for GitHub events and preview the events they match (add, test and enable require OMC_EVENT_WATCH=1)');
  command
    .command('add <name>')
    .description('save a rule; it starts off')
    .requiredOption('--repo <owner/repo>', 'GitHub repository')
    .requiredOption('--on <event>', `event: ${EVENTS.join(', ')}`)
    .option('--prompt <text>', 'prompt for the agent')
    .option('--prompt-file <file>', 'read the prompt from a file')
    .option('--session <id|current>', 'resume this Claude session')
    .option('--new', 'start a new session in a copy of the repository')
    .option('--pr <n>', 'only this pull request (pr-merged only)')
    .option('--author <login>', 'only events by this author')
    .option('--label <name>', 'only events with this label (not CI)')
    .option('--branch <name>', 'only events on this branch (not issue-opened)')
    .option('--title <text>', 'only events whose title contains this text')
    .option('--cwd <dir>', 'repository directory for --new (default: the current directory)')
    .option('--access <mode>', 'read or edit (--new only; default read)')
    .option('--allow-command <cmd>', 'command the agent may run (--access edit only; repeatable)', collect, [])
    .option('--max-usd <n>', 'spending limit per run (required with --new)')
    .option('--model <name>', 'model for --new')
    .option('--max-runs-per-day <n>', `runs per day, 1 to 100 (default ${DEFAULT_RUNS_PER_DAY})`)
    .action(async (name: string, options: AddOptions) => {
      process.exitCode = await runEventRules({ action: 'add', name, options });
    });
  command
    .command('test <name>')
    .description('show the recent events the rule matches; saves nothing and starts nothing')
    .action(async (name: string) => {
      process.exitCode = await runEventRules({ action: 'test', name });
    });
  command
    .command('enable <name>')
    .description('turn a rule on; the background watcher runs it')
    .action(async (name: string) => {
      process.exitCode = await runEventRules({ action: 'enable', name });
    });
  command
    .command('runs [name]')
    .description(`show the last ${RUNS_SHOWN} runs, or the runs of one rule`)
    .action(async (name?: string) => {
      process.exitCode = await runEventRules({ action: 'runs', name });
    });
  command
    .command('list')
    .description('list the saved rules')
    .action(async () => {
      process.exitCode = await runEventRules({ action: 'list' });
    });
  command
    .command('disable <name>')
    .description('turn a rule off')
    .action(async (name: string) => {
      process.exitCode = await runEventRules({ action: 'disable', name });
    });
  command
    .command('remove <name>')
    .description('delete a rule')
    .action(async (name: string) => {
      process.exitCode = await runEventRules({ action: 'remove', name });
    });
  return command;
}

/** Runs one `omc event-rules` action and returns the process exit code. Nothing is written when a check fails. */
export async function runEventRules(request: EventRulesRequest, deps: EventRulesDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  if (ENV_GATED.has(request.action) && env.OMC_EVENT_WATCH !== '1') {
    console.error(`omc event-rules ${request.action} is off: set OMC_EVENT_WATCH=1 to enable it`);
    return 1;
  }
  const file = deps.file ?? eventRulesFile();
  const platform = deps.platform ?? process.platform;
  try {
    switch (request.action) {
      case 'add':
        return addRuleCommand(request.name, request.options, file, deps);
      case 'test':
        return await testRuleCommand(request.name, file, deps);
      case 'enable':
        return await enableCommand(request.name, file, deps);
      case 'runs':
        return runsCommand(request.name, file, platform);
      case 'list':
        return listCommand(file, platform);
      case 'disable': {
        const rule = disableRule(request.name, file);
        console.log(`rule ${rule.name} is off`);
        stopIdleRulesWatcher(file, platform);
        return 0;
      }
      case 'remove':
        removeRule(request.name, file);
        removeRuleMessages(request.name);
        console.log(`rule ${request.name} removed`);
        stopIdleRulesWatcher(file, platform);
        return 0;
    }
  } catch (error) {
    console.error(messageOf(error));
    return 1;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseWhole(flag: string, text: string): number {
  if (!WHOLE_NUMBER.test(text)) throw new Error(`${flag} must be a whole number`);
  return Number(text);
}

function parseDecimal(flag: string, text: string): number {
  if (!DECIMAL_NUMBER.test(text)) throw new Error(`${flag} must be a number`);
  return Number(text);
}

/** The prompt text: from --prompt, or from the file named by --prompt-file. Exactly one of them is given. */
function promptOf(options: AddOptions): string {
  if (options.prompt !== undefined && options.promptFile !== undefined) {
    throw new Error('use exactly one of --prompt or --prompt-file');
  }
  if (options.prompt !== undefined) return options.prompt;
  if (options.promptFile === undefined) throw new Error('use exactly one of --prompt or --prompt-file');
  try {
    return readFileSync(resolve(options.promptFile), 'utf8');
  } catch (error) {
    throw new Error(`cannot read --prompt-file ${options.promptFile}: ${messageOf(error)}`);
  }
}

function addRuleCommand(name: string, options: AddOptions, file: string, deps: EventRulesDeps): number {
  const env = deps.env ?? process.env;
  const on = EVENTS.find((event) => event === options.on);
  if (on === undefined) throw new Error(`--on must be one of ${EVENTS.join(', ')}`);
  const promptFlag = options.promptFile !== undefined ? '--prompt-file' : '--prompt';
  const prompt = promptOf(options);
  const target = targetOf(options, env, deps);
  const filter: NewRule['filter'] = {};
  if (options.pr !== undefined) filter.pr = parseWhole('--pr', options.pr);
  if (options.author !== undefined) filter.author = options.author;
  if (options.label !== undefined) filter.label = options.label;
  if (options.branch !== undefined) filter.branch = options.branch;
  if (options.title !== undefined) filter.title = options.title;
  const maxRunsPerDay = options.maxRunsPerDay === undefined
    ? DEFAULT_RUNS_PER_DAY
    : parseWhole('--max-runs-per-day', options.maxRunsPerDay);

  let saved: EventRule;
  try {
    // parseRule inside addRule checks the rule; its messages name fields, so the flag is added here.
    saved = addRule({ name, repo: options.repo, on, filter, prompt, target, maxRunsPerDay }, file);
  } catch (error) {
    throw new Error(withFlag(messageOf(error), promptFlag));
  }
  console.log(`rule ${saved.name} added, off. Check it with: omc event-rules test ${saved.name}`);
  if (saved.target.kind === 'new' && saved.target.access === 'edit') {
    console.log(editNotice(saved.target.commands));
  }
  if (saved.target.kind === 'session') {
    for (const line of sessionNoticeLines(saved.target.sessionId)) console.log(line);
  }
  return 0;
}

function withFlag(message: string, promptFlag: string): string {
  if (message.startsWith('prompt ')) return `${promptFlag}: ${message}`;
  const hit = RULE_FLAGS.find(([pattern]) => pattern.test(message));
  return hit ? `${hit[1]}: ${message}` : message;
}

function targetOf(options: AddOptions, env: NodeJS.ProcessEnv, deps: EventRulesDeps): NewRule['target'] {
  if ((options.session === undefined) === (options.new !== true)) {
    throw new Error('use exactly one of --session or --new');
  }
  return options.session !== undefined ? sessionTargetOf(options, env) : newTargetOf(options, deps);
}

/** --session: resumes a session. The flags of a new session do not apply, so they are refused rather than ignored. */
function sessionTargetOf(options: AddOptions, env: NodeJS.ProcessEnv): NewRule['target'] {
  const newOnly: ReadonlyArray<readonly [string, boolean]> = [
    ['--cwd', options.cwd !== undefined],
    ['--access', options.access !== undefined],
    ['--max-usd', options.maxUsd !== undefined],
    ['--model', options.model !== undefined],
  ];
  for (const [flag, given] of newOnly) {
    if (given) throw new Error(`${flag} only works with --new`);
  }
  if (options.allowCommand.length > 0) throw new Error('--allow-command only works with --new and --access edit');
  const value = options.session ?? '';
  const sessionId = value === 'current' ? (env[SESSION_ENV] ?? '') : value;
  if (sessionId === '') {
    throw new Error(value === 'current'
      ? `--session current needs ${SESSION_ENV}, which Claude Code sets`
      : '--session needs a session id or current');
  }
  validateSessionId(sessionId);
  return { kind: 'session', sessionId };
}

function newTargetOf(options: AddOptions, deps: EventRulesDeps): NewRule['target'] {
  if (options.maxUsd === undefined) throw new Error('--max-usd is required with --new');
  const access = accessOf(options.access);
  if (access === 'edit') requireGitForEdit();
  const cwd = resolve(options.cwd ?? process.cwd());
  if (!isDirectory(cwd)) throw new Error(`--cwd is not a directory: ${cwd}`);
  const claude = (deps.claude ?? resolveWakeClaude)();
  if (claude === null) throw new Error(CLAUDE_MISSING);
  const target: Extract<NewRule['target'], { kind: 'new' }> = {
    kind: 'new',
    cwd,
    access,
    commands: options.allowCommand,
    maxUsd: parseDecimal('--max-usd', options.maxUsd),
    claude,
  };
  if (options.model !== undefined) target.model = options.model;
  if (access === 'edit') target.remote = remoteOf(cwd, options.repo);
  return target;
}

/**
 * An edit session turns git hooks off with GIT_CONFIG_COUNT, which git reads from 2.31; an older git would run the hooks of the
 * event commit. This is the refusal run.ts gives each run, given here so that `add` fails at once.
 */
function requireGitForEdit(): void {
  const result = spawnSync('git', ['--version'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: LOCAL_GIT_TIMEOUT_MS,
    windowsHide: true,
  });
  const printed = (result.stdout ?? '').trim();
  const match = /^git version (\d+)\.(\d+)/.exec(printed);
  if (result.status !== 0 || match === null) throw new Error(`cannot read the git version (${result.error?.message ?? printed})`);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major < 2 || (major === 2 && minor < 31)) {
    throw new Error(`git ${printed.replace('git version ', '')} is older than 2.31: an edit session cannot turn git hooks off`);
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function accessOf(value: string | undefined): 'read' | 'edit' {
  if (value === undefined || value === 'read') return 'read';
  if (value === 'edit') return 'edit';
  throw new Error('--access must be read or edit');
}

/** The git remote of `cwd` whose address is GitHub `repo`. `origin` wins when several match. */
function remoteOf(cwd: string, repo: string): string {
  const matches = gitLines(cwd, ['remote']).filter((name) => {
    const address = gitLines(cwd, ['remote', 'get-url', name])[0];
    const parsed = address === undefined ? undefined : githubRepoOf(address);
    return parsed !== undefined && `${parsed.owner}/${parsed.repo}`.toLowerCase() === repo.toLowerCase();
  });
  if (matches.length === 0) throw new Error(`${cwd} has no git remote for ${repo}`);
  return matches.includes('origin') ? 'origin' : matches[0];
}

/** The non-empty lines of a git command in `cwd`; none when git fails, for example outside a repository. */
function gitLines(cwd: string, args: string[]): string[] {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: LOCAL_GIT_TIMEOUT_MS,
    windowsHide: true,
  });
  if (result.status !== 0) return [];
  return result.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '');
}

/**
 * What the agent may do with an edit copy. An allowed command runs its program with the account's rights, so when commands are
 * allowed the notice says what a script they start can do.
 */
function editNotice(commands: string[]): string {
  if (commands.length === 0) {
    return 'The agent can read, edit, move and delete files in its own worktree, commit there, and read pull requests, issues and runs with gh.';
  }
  return `The agent can read, edit, move and delete files in its own worktree, commit there, read pull requests, issues and runs with gh, and run: ${commands.join(', ')}. `
    + 'An allowed command can start a script that does anything your account can, including git push and gh pr comment.';
}

/** Reads the recent events of the rule's repository, one page per kind, and says which the rule would start. Writes nothing. */
async function testRuleCommand(name: string, file: string, deps: EventRulesDeps): Promise<number> {
  const rule = findRule(name, file);
  const problem = (deps.checkGh ?? checkGh)();
  if (problem !== undefined) throw new Error(problem.replace(GH_HINT, ''));
  const read = await readRepoEvents(rule.repo, [rule.on], { list: 0, ci: 0 }, createEventsState(), deps.gh ?? runGh, 'preview', deps.now)
    .catch((error: unknown) => {
      throw new Error(`cannot read ${rule.repo}: ${terminalText(messageOf(error))}`);
    });
  // readRepoEvents returns oldest first; the newest event is shown first.
  const rows = read.events
    .map((event) => ({ event, reason: mismatch(rule, event) }))
    .reverse();
  for (const row of rows) console.log(testLine(row.event, row.reason));
  const matches = rows.filter((row) => row.reason === null).length;
  if (matches === 0) {
    console.log('No recent event matches. Check the filter before you turn the rule on.');
  } else {
    console.log(`${matches} of ${rows.length} recent events match.`);
  }
  return 0;
}

function testLine(event: RepoEvent, reason: string | null): string {
  const verdict = reason === null ? 'would run' : 'skipped';
  const subject = event.number === null ? event.title : `#${event.number} ${event.title}`;
  const tail = reason === null ? '' : `  ${terminalText(reason)}`;
  return `${verdict.padEnd(9)}  ${localStamp(event.at)}  ${terminalText(subject)}  (${terminalText(event.author ?? 'none')})${tail}`;
}

/** The time in the local zone, to the minute. An unparsable time is shown as it came. */
function localStamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function findRule(name: string, file: string): EventRule {
  const { rules, unreadable } = listRules(file);
  const rule = rules.find((candidate) => candidate.name === name);
  if (rule !== undefined) return rule;
  const broken = unreadable.find((entry) => entry.name === name);
  if (broken !== undefined) throw new Error(`rule ${name} is unreadable: ${broken.reason}`);
  throw new Error(`no rule named ${name}`);
}

function listCommand(file: string, platform: NodeJS.Platform): number {
  const { rules, unreadable } = listRules(file);
  if (rules.length === 0 && unreadable.length === 0) {
    console.log('No event rules yet. Add one with: omc event-rules add <name> --repo <owner/repo> --on <event> --prompt <text> --new --max-usd <n>');
    return 0;
  }
  const todayRuns = runsTodayOf();
  const repoErrors = readRepoStatus();
  const watcher = runningDaemon();
  for (const rule of rules) {
    console.log(listLine(rule, todayRuns === undefined ? 'unknown' : String(todayRuns.get(rule.id) ?? 0)));
    if (!rule.enabled) continue;
    if (rule.target.kind === 'session') {
      for (const line of sessionWaitingLines(rule.target.sessionId)) console.log(line);
    }
    const error = repoErrors[rule.repo];
    if (error !== undefined) console.log(`  last read error ${localStamp(error.at)}: ${terminalText(error.error)}`);
    if (watcher === null) {
      console.log(`  watcher: not running, ${watchHintOf('start --rules-only', platform)}`);
    } else if (watcher.rules === undefined) {
      console.log(`  watcher: runs without rule support. Restart it: ${restartHintOf(platform)}.`);
    }
  }
  for (const entry of unreadable) {
    console.log(`unreadable  ${terminalText(entry.name)}: ${terminalText(entry.reason)}`);
  }
  return 0;
}

const SESSION_LISTENS = 'The session must run with OMC_EVENT_WATCH=1. It listens for 12 hours after each turn.';
const SESSION_NOT_LISTENING_NOW = 'The session is not listening now. It starts listening after its next turn.';

/** What `add --session` and `enable` say of a rule that resumes a session. */
function sessionNoticeLines(sessionId: string): string[] {
  return sessionListening(sessionId) ? [SESSION_LISTENS] : [SESSION_LISTENS, SESSION_NOT_LISTENING_NOW];
}

/** What `list` says of an enabled rule that resumes a session: the messages waiting for it, and whether it is listening now. */
function sessionWaitingLines(sessionId: string): string[] {
  const waiting = peekMessages(sessionId).length;
  const lines = [`  waiting for the session: ${waiting}`];
  if (waiting > 0 && !sessionListening(sessionId)) lines.push('  session is not listening; it gets this at its next prompt');
  return lines;
}

function listLine(rule: EventRule, runsToday: string): string {
  const parts = [rule.name, rule.enabled ? 'on' : 'off', rule.repo, rule.on, filterText(rule.filter), targetText(rule.target), `runs today ${runsToday}`];
  return parts.map((part) => terminalText(part)).join('  ');
}

/** The last read error of each repository, from rule-status.json. Empty when the file is missing or unreadable. */
function readRepoStatus(): RuleStatus['repos'] {
  const file = ruleStatusFile();
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<RuleStatus>;
    return parsed.repos ?? {};
  } catch {
    return {};
  }
}

/** The rows of the run journal. This command only reads, so a write failure of the watcher is not its to report. */
function journalRows(): RuleRow[] {
  return createJournal({ log: (line) => console.error(line) }).rows();
}

/**
 * The runs of each rule today. Undefined when the run journal cannot be read: the rules are still listed, and the error is printed once.
 */
function runsTodayOf(): Map<string, number> | undefined {
  try {
    return runsToday(foldRows(journalRows()), Date.now());
  } catch (error) {
    console.error(`cannot read ${ruleRunsFile()}: ${messageOf(error)}; no rule session starts until it can be read`);
    return undefined;
  }
}

/** Turns a rule on, then makes sure a background watcher runs event rules. Refuses a PR that is merged. */
async function enableCommand(name: string, file: string, deps: EventRulesDeps): Promise<number> {
  const rule = findRule(name, file);
  const problem = (deps.checkGh ?? checkGh)();
  if (problem !== undefined) throw new Error(problem.replace(GH_HINT, ''));
  if (rule.filter.pr !== undefined && (await prMerged(rule.repo, rule.filter.pr, deps))) {
    throw new Error(`PR #${rule.filter.pr} is already merged, so this rule would never run`);
  }
  const saved = enableRule(name, file);
  if (runningDaemon() === null) {
    startBackground(
      [process.argv[1] ?? '', 'event-watch', '--foreground', '--rules-only', '--interval', '15', '--stale-min', '10'],
      deps.spawn,
      { rules: 'only' },
    );
  }
  const watcher = runningDaemon();
  if (watcher === null) throw new Error(`event-watch did not stay running; its log: ${eventWatchLogFile()}`);
  if (watcher.rules === undefined) {
    console.error(`event-watch runs without rule support. Restart it: ${restartHintOf(deps.platform ?? process.platform)}.`);
    return 1;
  }
  console.log(`rule ${saved.name} is on; the background watcher runs it`);
  if (saved.target.kind === 'session') {
    for (const line of sessionNoticeLines(saved.target.sessionId)) console.log(line);
  }
  return 0;
}

/**
 * Once no rule is on, a rules-only watcher has nothing to run: it is stopped, or, while one of its rule sessions runs,
 * the command that stops it is printed. A session that an earlier watcher left open and this one took over counts too:
 * stopping this watcher would leave its claude without anyone to end it. A watcher that also runs the watchers is left alone.
 * When the run journal cannot be read, no session can be ruled out: the watcher stays and the stop command is printed for later.
 */
function stopIdleRulesWatcher(file: string, platform: NodeJS.Platform): void {
  const watcher = runningDaemon();
  if (watcher?.rules !== 'only' || listRules(file).rules.some((rule) => rule.enabled)) return;
  let running: boolean;
  try {
    running = ruleSessionRunning();
  } catch (error) {
    console.error(`the rules-only watcher (pid ${watcher.pid}) stays: cannot read ${ruleRunsFile()} to rule out a running rule session (${messageOf(error)})`);
    console.error(`once no session runs, ${watchHintOf('stop', platform)}`);
    return;
  }
  if (running) {
    console.log(`the rules-only watcher (pid ${watcher.pid}) stays while its rule session runs; then ${watchHintOf('stop', platform)}`);
    return;
  }
  try {
    stopBackground();
  } catch (error) {
    // The rule is off either way. Say what is left: a watcher that still runs keeps its record, a stopped one may leave runs open.
    const stillRunning = runningDaemon() !== null;
    console.error(`the rules-only watcher (pid ${watcher.pid}) ${stillRunning ? 'is still running' : 'has stopped'}: ${messageOf(error)}`);
    if (stillRunning) console.error(`then ${watchHintOf('stop', platform)}`);
    return;
  }
  console.log(`the rules-only watcher (pid ${watcher.pid}) is stopped: no rule is on`);
}

/**
 * The command that runs `omc event-watch <args>` with its switch on, in the shell syntax of `platform`. cmd needs the quoted set
 * form: an unquoted value would keep the space before `&&`, and the watcher checks for exactly "1".
 */
function watchHintOf(args: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return `run: OMC_EVENT_WATCH=1 omc event-watch ${args}`;
  return `run in cmd: set "OMC_EVENT_WATCH=1" && omc event-watch ${args}, or in PowerShell: $env:OMC_EVENT_WATCH='1'; omc event-watch ${args}`;
}

/** The two steps that replace a watcher without rule support: stop it, then start the rules-only one. */
function restartHintOf(platform: NodeJS.Platform): string {
  return `${watchHintOf('stop', platform)}, then ${watchHintOf('start --rules-only', platform)}`;
}

/** Whether GitHub reports pull request `number` of `repo` as merged. A failed read throws. */
async function prMerged(repo: string, number: number, deps: EventRulesDeps): Promise<boolean> {
  const result = await (deps.gh ?? runGh)(['api', `repos/${repo}/pulls/${number}`]);
  if (result.code !== 0) throw new Error(`cannot read PR #${number} of ${repo}: ${terminalText(result.stderr.trim())}`);
  const pull = JSON.parse(result.stdout) as { merged_at?: string | null };
  return typeof pull.merged_at === 'string';
}

/** `runs`: the last runs, or the runs of one rule, each with its outcome, its reply and how to resume its session. */
function runsCommand(name: string | undefined, file: string, platform: NodeJS.Platform): number {
  const rule = name === undefined ? undefined : findRule(name, file);
  const rows = journalRows();
  const entries = runEntries(rows, foldRows(rows), rule);
  if (entries.length === 0) {
    console.log(rule === undefined ? 'No rule runs yet.' : `No runs of ${rule.name} yet.`);
    return 0;
  }
  const now = Date.now();
  for (const entry of entries.slice(-RUNS_SHOWN)) printEntry(entry, now, platform);
  return 0;
}

/**
 * The lines of `runs` in time order, for every rule or only for `rule`. A cancelled run is left out: nothing happened to show.
 * A rule shows its own runs, expiries and unwritten messages; a read gap or truncation belongs to the repository of the rule.
 */
function runEntries(rows: readonly RuleRow[], state: RuleState, rule: EventRule | undefined): RunEntry[] {
  const entries: RunEntry[] = [];
  for (const run of state.runs.values()) {
    if (run.done?.end === 'cancelled') continue;
    if (rule === undefined || run.ruleId === rule.id) entries.push({ at: run.openedAt, kind: 'run', run });
  }
  for (const row of rows) {
    const at = Date.parse(row.at);
    if (row.type === 'expired' && (rule === undefined || row.ruleId === rule.id)) {
      entries.push({ at, kind: 'expired', row });
    } else if (row.type === 'gap' && (rule === undefined || row.repo === rule.repo)) {
      entries.push({ at, kind: 'gap', row });
    } else if (row.type === 'truncated' && (rule === undefined || row.repo === rule.repo)) {
      entries.push({ at, kind: 'truncated', row });
    } else if (row.type === 'undelivered' && (rule === undefined || row.ruleId === rule.id)) {
      entries.push({ at, kind: 'undelivered', row });
    }
  }
  return entries.sort((a, b) => a.at - b.at);
}

function printEntry(entry: RunEntry, now: number, platform: NodeJS.Platform): void {
  if (entry.kind === 'truncated') {
    console.log(`${localStamp(entry.row.at)}  ${terminalText(entry.row.repo)}  ${terminalText(entry.row.kind)}`);
    console.log('  More events than one read can hold; older ones were skipped.');
    return;
  }
  if (entry.kind === 'gap') {
    console.log(`${localStamp(entry.row.at)}  ${terminalText(entry.row.repo)}  events not read`);
    console.log(`  Events between ${localStamp(entry.row.from)} and ${localStamp(entry.row.to)} were not read. Matching events of that time start no rule session.`);
    return;
  }
  if (entry.kind === 'expired') {
    console.log(`${localStamp(entry.row.at)}  ${terminalText(entry.row.rule)}  ${terminalText(entry.row.subject)}  expired after 24 h without a session`);
    return;
  }
  if (entry.kind === 'undelivered') {
    console.log(`${localStamp(entry.row.at)}  ${terminalText(entry.row.rule)}  ${terminalText(entry.row.subject)}  message not written to its session`);
    console.log(`  ${terminalText(entry.row.reason)}`);
    return;
  }
  printRun(entry.run, now, platform);
}

/** A run: its header, its outcome, its reply, and how to resume its session once claude has started. */
function printRun(run: RuleRun, now: number, platform: NodeJS.Platform): void {
  const { started, done } = run;
  const head = `${localStamp(new Date(run.openedAt).toISOString())}  ${terminalText(run.rule)}  ${terminalText(run.subject)}`;
  if (done?.end === 'not-started') {
    console.log(`${head}  failed to start${done.reason === null ? '' : `: ${terminalText(done.reason)}`}`);
    return;
  }
  console.log(started === null ? head : `${head}  ${terminalText(started.title)}`);
  console.log(`  ${outcomeText(run, now)}`);
  const reply = replyOf(run.run);
  if (reply !== undefined) {
    for (const line of reply.trimEnd().split(/\r?\n/)) console.log(`  ${terminalText(line.replace(/\t/g, '    '))}`);
  }
  if (started === null) return;
  for (const line of resumeLinesOf(started.worktree ?? started.cwd, started.sessionId, platform)) {
    console.log(`  ${terminalText(line)}`);
  }
}

/**
 * The outcome of a run. Without a `done` row it is still going; a run that no watcher has written to within the open limit is unknown.
 */
function outcomeText(run: RuleRun, now: number): string {
  if (run.done === null) {
    if (now - run.lastAt >= RUN_OPEN_LIMIT_MS) return 'unknown: no watcher has closed it';
    if (run.phase === 'copying') return 'preparing the copy';
    return run.phase === 'spawning' ? 'starting claude' : 'running';
  }
  const { end, reason, costUsd } = run.done;
  const cost = costUsd === undefined ? '' : `, $${costUsd.toFixed(2)}`;
  if (end === 'ok') return `ok${cost}`;
  return `${end}${reason === null ? '' : `: ${terminalText(reason)}`}${cost}`;
}

/** The reply of a run, or undefined when it has none. */
function replyOf(run: string): string | undefined {
  const file = ruleRunOutputFile(run);
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
}

/** Characters that cmd or PowerShell expands inside double quotes, or that PowerShell reads as a wildcard in a path. */
const SHELL_EXPANDED = /[$`%[\]*?]/;

/**
 * The lines that resume a run's session in its directory. POSIX shells get one line with a single-quoted cd. Windows gets
 * two lines, pushd and then the resume, which cmd and PowerShell both run; pushd also changes the drive, cd does not in cmd.
 * A directory with a character a shell expands gets one complete line per shell instead, with a PowerShell literal path.
 */
function resumeLinesOf(dir: string, sessionId: string, platform: NodeJS.Platform): string[] {
  const resume = `claude --resume ${sessionId}`;
  if (platform === 'win32') {
    if (!SHELL_EXPANDED.test(dir)) return [`pushd "${dir}"`, resume];
    return [
      `cmd: pushd "${dir}" && ${resume}`,
      `PowerShell: Push-Location -LiteralPath '${dir.replace(/'/g, "''")}'; ${resume}`,
    ];
  }
  return [`cd '${dir.replace(/'/g, "'\\''")}' && ${resume}`];
}

function filterText(filter: EventRule['filter']): string {
  const parts: string[] = [];
  if (filter.pr !== undefined) parts.push(`pr #${filter.pr}`);
  if (filter.author !== undefined) parts.push(`author ${filter.author}`);
  if (filter.label !== undefined) parts.push(`label ${filter.label}`);
  if (filter.branch !== undefined) parts.push(`branch ${filter.branch}`);
  if (filter.title !== undefined) parts.push(`title "${filter.title}"`);
  return parts.length > 0 ? parts.join(', ') : 'any';
}

function targetText(target: EventRule['target']): string {
  if (target.kind === 'session') return `session ${target.sessionId}`;
  const commands = target.commands.length > 0 ? `, commands ${target.commands.join(', ')}` : '';
  return `new in ${target.cwd}, ${target.access}${commands}`;
}
