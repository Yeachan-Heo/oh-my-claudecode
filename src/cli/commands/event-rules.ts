import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Command } from 'commander';
import { createEventsState, readRepoEvents } from '../../features/event-rules/github-events.js';
import { mismatch } from '../../features/event-rules/match.js';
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

export type EventRulesAction = 'add' | 'test' | 'enable' | 'list' | 'disable' | 'remove';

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
  | { action: 'list' };

export interface EventRulesDeps {
  /** The rules file. Defaults to the rules file of the global OMC state. */
  file?: string;
  /** Environment for OMC_EVENT_WATCH and CLAUDE_CODE_SESSION_ID. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  gh?: GhRunner;
  /** Returns why gh cannot read GitHub, or undefined when it can. */
  checkGh?: () => string | undefined;
  /** The claude binary a new session runs. */
  claude?: () => string | null;
  /** Time source for the event reads, in ms since the epoch. */
  now?: () => number;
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
    .description('turn a rule on; this version only stores it')
    .action(async (name: string) => {
      process.exitCode = await runEventRules({ action: 'enable', name });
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
  try {
    switch (request.action) {
      case 'add':
        return addRuleCommand(request.name, request.options, file, deps);
      case 'test':
        return await testRuleCommand(request.name, file, deps);
      case 'enable': {
        const rule = enableRule(request.name, file);
        console.log(`rule ${rule.name} is on. This version only stores and shows rules: none of them runs yet.`);
        return 0;
      }
      case 'list':
        return listCommand(file);
      case 'disable': {
        const rule = disableRule(request.name, file);
        console.log(`rule ${rule.name} is off`);
        return 0;
      }
      case 'remove':
        removeRule(request.name, file);
        console.log(`rule ${request.name} removed`);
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
  return { kind: 'session', sessionId };
}

function newTargetOf(options: AddOptions, deps: EventRulesDeps): NewRule['target'] {
  if (options.maxUsd === undefined) throw new Error('--max-usd is required with --new');
  const access = accessOf(options.access);
  const cwd = resolve(options.cwd ?? process.cwd());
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

/** What the agent may do with an edit copy. The last sentence is dropped when a command pushes or comments. */
function editNotice(commands: string[]): string {
  if (commands.length === 0) {
    return 'The agent can read, edit, move and delete files in its own worktree, commit there, and read pull requests, issues and runs with gh.';
  }
  const base = `The agent can read, edit, move and delete files in its own worktree, commit there, read pull requests, issues and runs with gh, and run: ${commands.join(', ')}.`;
  const pushesOrComments = commands.some((command) => command.startsWith('git push') || command.startsWith('gh '));
  return pushesOrComments ? base : `${base} It is not allowed to push or comment.`;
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

function listCommand(file: string): number {
  const { rules, unreadable } = listRules(file);
  if (rules.length === 0 && unreadable.length === 0) {
    console.log('No event rules yet. Add one with: omc event-rules add <name> --repo <owner/repo> --on <event> --prompt <text> --new --max-usd <n>');
    return 0;
  }
  for (const rule of rules) console.log(listLine(rule));
  for (const entry of unreadable) {
    console.log(`unreadable  ${terminalText(entry.name)}: ${terminalText(entry.reason)}`);
  }
  if (rules.some((rule) => rule.enabled)) {
    console.log('Enabled rules are saved but not run yet: this version only stores and shows them.');
  }
  return 0;
}

function listLine(rule: EventRule): string {
  const parts = [rule.name, rule.enabled ? 'on' : 'off', rule.repo, rule.on, filterText(rule.filter), targetText(rule.target)];
  return parts.map((part) => terminalText(part)).join('  ');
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
