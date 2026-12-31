/**
 * The engine of event rules. Each tick reads the repositories of the enabled rules, queues the events that match them, and
 * starts one `claude -p` session per queued event: at most MAX_SESSIONS at a time and maxRunsPerDay per rule. tick() never
 * waits for a session to end; close() stops the sessions still running. Only rules that start a new session run here.
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { cleanHostText, untrustedEnvelope } from '../../../scripts/lib/context-text-sanitize.mjs';
import { providerLib } from '../../../scripts/lib/provider-lib.mjs';
import { ISOLATED_ARGS } from '../../a2a/claude-run.js';
import { wakeEnv } from '../../cli/commands/cron-wake.js';
import { atomicWriteFileSync, atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { appendBoundedJsonl, readJsonlRows } from '../../lib/bounded-jsonl.js';
import { type ClaudeOnce, type ClaudeOnceResult, runClaudeOnce } from '../../lib/claude-once.js';
import { getProcessStartIdentitySync, isProcessAlive, killProcessTreeSync } from '../../platform/process-utils.js';
import { type GhRunner, runGh } from '../pr-watch/gh.js';
import { eventWatchStateDir } from '../event-watch/paths.js';
import { claimEventId, recordEventDelivered, releaseEventId } from '../event-watch/register.js';
import { createEventsState, type EventsState, readRepoEvents } from './github-events.js';
import { mismatch } from './match.js';
import { eventRulesFile, listRules } from './rules.js';
import { ruleNotice } from './notice.js';
import type { EventRule, RepoEvent, RuleEvent, RuleRow, RuleStatus } from './types.js';

type NewTarget = Extract<EventRule['target'], { kind: 'new' }>;

interface SettingsLib {
  starterCommand(program: string, args: string[], options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv }): { file: string; args: string[] };
}

const DAY_MS = 24 * 60 * 60_000;
/** A read after the last good one starts this long before it, so an event that was not yet visible is still caught. */
const READ_OVERLAP_MS = 10 * 60_000;
const MAX_SESSIONS = 2;
const SESSION_LIMIT_MS = 60 * 60_000;
const START_TRIES = 3;
export const RUNS_KEEP = 400;
const OUTPUTS_KEEP = 50;
const STOP_GRACE_MS = 5_000;
const STOP_WAIT_MS = 2_000;
const TITLE_MAX = 200;
const GIT_TIMEOUT_MS = 120_000;
const CI_KINDS: ReadonlySet<RuleEvent> = new Set<RuleEvent>(['ci-passed', 'ci-failed']);
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';
const READ_TOOLS = ['Read', 'Grep', 'Glob', 'Bash'];
const GH_READS = ['Bash(gh pr view:*)', 'Bash(gh pr diff:*)', 'Bash(gh issue view:*)', 'Bash(gh run view:*)'];
/**
 * Add, and a commit with a message. A prefix rule does not bind the arguments after the prefix: a later `-F <file>`, `--template`
 * or `-e` still matches `git commit -m:*`. The list narrows the commands; it does not confine them.
 */
const GIT_WRITES = ['Bash(git add:*)', 'Bash(git commit -m:*)'];

export function ruleRunsFile(dir: string = eventWatchStateDir()): string {
  return join(dir, 'rule-runs.jsonl');
}

export function ruleStatusFile(dir: string = eventWatchStateDir()): string {
  return join(dir, 'rule-status.json');
}

export function ruleRunOutputFile(run: string, dir: string = eventWatchStateDir()): string {
  return join(dir, 'rule-runs', `${run}.txt`);
}

export interface RuleRunnerOptions {
  log: (line: string) => void;
  /** The rules file. Default: eventRulesFile(). */
  file?: string;
  /** Claims, runs, status and worktrees live here. Default: eventWatchStateDir(). */
  stateDir?: string;
  /** The gh runner. Default: runGh. */
  gh?: GhRunner;
  /** Starts one claude run. Default: runClaudeOnce. */
  runClaude?: (run: ClaudeOnce) => Promise<ClaudeOnceResult>;
  /** Sends a notice for a failed run. Default: ruleNotice. */
  notify?: (text: string) => Promise<void>;
  /** Time source, in ms since the epoch. Default: Date.now. */
  clock?: () => number;
}

export interface RuleRunner {
  /** One read of every repository of the enabled rules, then the starts that are due. Never rejects, never waits for a session. */
  tick(): Promise<void>;
  /** Stops the sessions still running and writes their rows. */
  close(): Promise<void>;
}

interface Active {
  readonly rule: EventRule;
  readonly target: NewTarget;
  readonly enabledMs: number;
}

interface Queued {
  readonly active: Active;
  readonly event: RepoEvent;
}

interface Session {
  readonly run: string;
  readonly rule: string;
  readonly subject: string;
  readonly pid: number | undefined;
  finished: boolean;
}

interface Launched {
  readonly run: string;
  readonly short: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly worktree: string | null;
  readonly pid: number | undefined;
  readonly finished: Promise<ClaudeOnceResult>;
}

interface Outcome {
  readonly ok: boolean;
  readonly text: string;
  readonly costUsd?: number;
  readonly reason: string | null;
}

/** A process group of a session: its leader's pid and start identity, taken right after the spawn; null where the read failed. */
interface Member {
  readonly pid: number;
  readonly start: string | null;
}

/**
 * A run that an earlier watcher opened and did not close. `spawned` says claude may have started (a spawning or started row);
 * `member` is its process group, when the started row had one.
 */
interface Orphan {
  readonly run: string;
  readonly rule: string;
  readonly key: string;
  readonly at: number;
  readonly spawned: boolean;
  readonly member: Member | null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function codeOrMessage(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  return code ?? messageOf(error);
}

function localDay(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function subjectOf(event: RepoEvent): string {
  if (event.number !== null) return `#${event.number}`;
  if (event.sha !== null) return `${event.kind} ${event.sha.slice(0, 7)}`;
  return event.kind;
}

function claimKeyOf(item: Queued): string {
  return `rule:${item.active.rule.id}:${item.event.key}`;
}

function branchOf(rule: string, short: string): string {
  return `omc-event/${rule}-${short}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(done: () => boolean, ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (!done() && Date.now() < until) await sleep(25);
}

/** Whether the process group `pid` still has a member (POSIX). A group id stays in use while its group has members. */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Whether a process group is the run's: `own`, another process's `foreign`, or not tellable yet (`unknown`). */
type Ownership = 'own' | 'foreign' | 'unknown';

/**
 * Whether `member` is still the process group it was when it started. While the leader lives its start identity must match, so a
 * reused pid is never taken for the run. A failed identity read while the leader lives is `unknown`: the group is checked again later.
 * Once the leader is gone its group id is in use only while the group has members, and those are the run's own. Windows has no
 * groups: only the leader's identity counts there. A member recorded without an identity cannot be verified, so it is `foreign`.
 */
function ownershipOf(member: Member): Ownership {
  const start = getProcessStartIdentitySync(member.pid);
  if (start !== null) return start === member.start ? 'own' : 'foreign';
  if (isProcessAlive(member.pid)) return member.start === null ? 'foreign' : 'unknown';
  if (process.platform === 'win32') return 'foreign';
  return groupAlive(member.pid) ? 'own' : 'foreign';
}

/** Signals the process group led by `pid`. Windows ends the tree of the leader. */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  if (process.platform === 'win32') {
    killProcessTreeSync(pid, signal);
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // The group ended between the check and the signal.
  }
}

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`git failed: ${stderr.trim() || error.message}`));
        else resolve(stdout);
      },
    );
  });
}

/**
 * An edit session turns git hooks off with GIT_CONFIG_COUNT, which git reads from 2.31. An older git would run the hooks of the
 * event commit inside the session, so the session is refused.
 */
async function requireGitHooksOff(cwd: string): Promise<void> {
  let printed: string;
  try {
    printed = (await git(cwd, ['--version'])).trim();
  } catch (error) {
    throw new Error(`cannot read the git version (${messageOf(error)})`);
  }
  const match = /^git version (\d+)\.(\d+)/.exec(printed);
  if (match === null) throw new Error(`cannot read the git version (${printed})`);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major < 2 || (major === 2 && minor < 31)) {
    throw new Error(`git ${printed.replace('git version ', '')} is older than 2.31: an edit session cannot turn git hooks off`);
  }
}

/** Removes the copy of a run that did not start, and the branch it made. */
async function discardCopy(cwd: string, path: string, branch: string): Promise<void> {
  await git(cwd, ['worktree', 'remove', '--force', path]);
  await git(cwd, ['branch', '-D', branch]);
}

/** The environment of a session: the cleaned environment of a model call. An edit session also gets no git hooks. */
function sessionEnv(access: 'read' | 'edit'): NodeJS.ProcessEnv {
  const env = wakeEnv(process.env, process.execPath);
  if (access === 'read') return env;
  const n = Number.parseInt(env.GIT_CONFIG_COUNT ?? '', 10) || 0;
  return {
    ...env,
    [`GIT_CONFIG_KEY_${n}`]: 'core.hooksPath',
    [`GIT_CONFIG_VALUE_${n}`]: NULL_DEVICE,
    GIT_CONFIG_COUNT: String(n + 1),
  };
}

/** The arguments of one session. The read and edit sets differ only in tools, permission mode, turns and allowed commands. */
function claudeArgs(target: NewTarget, sessionId: string): string[] {
  const common = [
    '-p',
    '--output-format',
    'json',
    '--session-id',
    sessionId,
    '--max-budget-usd',
    String(target.maxUsd),
    '--disallowedTools',
    'mcp__*',
    ...(target.model === undefined ? [] : ['--model', target.model]),
  ];
  if (target.access === 'read') {
    return [
      ...common,
      '--tools',
      READ_TOOLS.join(','),
      '--allowedTools',
      ['Read', 'Grep', 'Glob', ...GH_READS].join(','),
      '--permission-mode',
      'dontAsk',
      '--max-turns',
      '30',
      ...ISOLATED_ARGS,
    ];
  }
  return [
    ...common,
    '--permission-mode',
    'acceptEdits',
    '--max-turns',
    '50',
    ...ISOLATED_ARGS,
    '--allowedTools',
    [...GIT_WRITES, ...GH_READS, ...target.commands.map((command) => `Bash(${command})`)].join(','),
  ];
}

/** The stdin of a session: the rule's prompt, then the event inside the untrusted-content envelope. */
function sessionInput(prompt: string, event: RepoEvent, access: 'read' | 'edit'): string {
  const body = [
    `Event: ${event.kind}`,
    `Number: ${event.number ?? 'none'}`,
    `Title: ${cleanHostText(event.title, TITLE_MAX)}`,
    `Author: ${cleanHostText(event.author ?? 'none')}`,
    `Branch: ${cleanHostText(event.branch ?? 'none')}`,
    `URL: ${cleanHostText(event.url)}`,
  ].join('\n');
  const edit = access === 'edit' ? 'Read CLAUDE.md and AGENTS.md in the working directory first, if they exist.\n\n' : '';
  return `${prompt}\n\n${edit}${untrustedEnvelope(body, 'channel-message')}\n`;
}

interface Reply {
  readonly result?: unknown;
  readonly is_error?: unknown;
  readonly total_cost_usd?: unknown;
}

/** The JSON object claude printed, or undefined when it printed none. */
function replyOf(stdout: string): Reply | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Reply) : undefined;
  } catch {
    return undefined;
  }
}

function costOf(reply: Reply | undefined): number | undefined {
  const cost = reply?.total_cost_usd;
  return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

/** What a finished session means: ok with its text, or a failure with the reason. The cost is kept when claude exits with an error. */
function outcomeOf(result: ClaudeOnceResult): Outcome & { readonly raw: string } {
  const reply = replyOf(result.stdout);
  const costUsd = costOf(reply);
  const failed = (reason: string): Outcome & { readonly raw: string } => ({
    ok: false,
    text: '',
    raw: result.stdout || result.stderr,
    costUsd,
    reason,
  });
  if (result.timedOut) return failed(`timed out after ${SESSION_LIMIT_MS / 60_000} min`);
  if (result.code !== 0) return failed(result.code !== null ? `exit ${result.code}` : `signal ${result.signal}`);
  if (reply === undefined) return failed('printed no JSON');
  if (reply.is_error === true) return failed('reported an error');
  if (typeof reply.result !== 'string' || reply.result.trim() === '') return failed('returned no text');
  return { ok: true, text: reply.result.trim(), raw: reply.result, costUsd, reason: null };
}

function failedOutcome(reason: string): Outcome & { readonly raw: string } {
  return { ok: false, text: '', raw: '', reason };
}

/**
 * The runs of the rows that have no `done` row: copies, spawns and sessions that an earlier watcher did not close. A run with only
 * a copy has not spawned claude; the others may have.
 */
function unfinishedRuns(rows: RuleRow[]): Orphan[] {
  const open = new Map<string, Orphan>();
  for (const row of rows) {
    if (row.type === 'copying') {
      open.set(row.run, { run: row.run, rule: row.rule, key: row.key, at: Date.parse(row.at), spawned: false, member: null });
    } else if (row.type === 'spawning') {
      open.set(row.run, { run: row.run, rule: row.rule, key: row.key, at: Date.parse(row.at), spawned: true, member: null });
    } else if (row.type === 'started') {
      const member = typeof row.pid === 'number' ? { pid: row.pid, start: row.start } : null;
      open.set(row.run, { run: row.run, rule: row.rule, key: row.key, at: Date.parse(row.at), spawned: true, member });
    } else if (row.type === 'done') {
      open.delete(row.run);
    }
  }
  return [...open.values()];
}

/**
 * The runs that may have started claude: every run with a `started` row, and every run with a `spawning` row that no failed start
 * closed with `spawned: false`. A run whose claude never started is not in the set.
 */
function spawnedRuns(rows: RuleRow[]): Set<string> {
  const spawning = new Set<string>();
  const started = new Set<string>();
  for (const row of rows) {
    if (row.type === 'spawning') spawning.add(row.run);
    else if (row.type === 'started') started.add(row.run);
    else if (row.type === 'done' && row.spawned === false) spawning.delete(row.run);
  }
  return new Set([...started, ...spawning]);
}

/**
 * Runs per rule id that started on the local day of `now` and may have started claude, from `rows` and from `launched`, the runs
 * this process spawned (their rows may be missing). A run counts once.
 */
export function runsTodayByRule(
  rows: RuleRow[],
  now: number,
  launched: ReadonlyMap<string, { readonly ruleId: string; readonly at: number }> = new Map(),
): Map<string, number> {
  const day = localDay(now);
  const spawned = spawnedRuns(rows);
  const runs = new Map<string, string>();
  for (const row of rows) {
    if ((row.type === 'spawning' || row.type === 'started') && spawned.has(row.run) && localDay(Date.parse(row.at)) === day) {
      runs.set(row.run, row.ruleId);
    }
  }
  for (const [run, entry] of launched) {
    if (localDay(entry.at) === day) runs.set(run, entry.ruleId);
  }
  const counts = new Map<string, number>();
  for (const ruleId of runs.values()) counts.set(ruleId, (counts.get(ruleId) ?? 0) + 1);
  return counts;
}

/**
 * Rows the cap keeps whatever their age: truncated reads, and the rows of the day's runs. The rows of today's runs show whether an
 * event already has a run, and how many runs the day has (see runOpenedFor and todayCounts).
 */
export function retainedRow(row: RuleRow, day: string): boolean {
  if (row.type === 'truncated') return true;
  if (row.type === 'failed') return false;
  return localDay(Date.parse(row.at)) === day;
}

/** The repositories whose last read failed, as the status file holds them. A missing or unreadable file has none. */
function loadRepoErrors(file: string): Map<string, RuleStatus['repos'][string]> {
  if (!existsSync(file)) return new Map();
  try {
    const status = JSON.parse(readFileSync(file, 'utf8')) as Partial<RuleStatus>;
    return new Map(Object.entries(status.repos ?? {}));
  } catch {
    return new Map();
  }
}

/** The engine: state lives in the closure, so each runner owns its queue, sessions and day counts. */
export function createRuleRunner(options: RuleRunnerOptions): RuleRunner {
  const { log } = options;
  const file = options.file ?? eventRulesFile();
  const stateDir = options.stateDir ?? eventWatchStateDir();
  const gh = options.gh ?? runGh;
  const runClaude = options.runClaude ?? runClaudeOnce;
  const notify = options.notify ?? ((text: string) => ruleNotice(text, log));
  const clock = options.clock ?? Date.now;
  const runsFile = ruleRunsFile(stateDir);
  const statusFile = ruleStatusFile(stateDir);
  const worktreesDir = join(stateDir, 'worktrees');

  const repoStates = new Map<string, { events: EventsState; lastOkMs?: number }>();
  const repoErrors = loadRepoErrors(statusFile);
  const queue: Queued[] = [];
  const startTries = new Map<string, number>();
  const running = new Map<string, Session>();
  const groups = new Map<number, Member>();
  /** The runs this process spawned, by run id, with their rule id and start: kept even when their rows could not be written. */
  const launchedHere = new Map<string, { ruleId: string; at: number }>();
  const orphans: Orphan[] = unfinishedRuns(readRows());
  const announced = new Set<string>();
  let closed = false;
  let closing = false;
  let inTick: Promise<void> | undefined;

  function appendRow(row: RuleRow): void {
    const day = localDay(clock());
    appendBoundedJsonl(runsFile, row, { keep: RUNS_KEEP, retain: (value) => retainedRow(value as RuleRow, day) });
  }

  function safeAppend(row: RuleRow): void {
    try {
      appendRow(row);
    } catch (error) {
      log(`[event-rules] cannot write ${runsFile}: ${messageOf(error)}`);
    }
  }

  function readRows(): RuleRow[] {
    return readJsonlRows(runsFile) as RuleRow[];
  }

  /**
   * Runs of today per rule id that may have started claude, from the file and from this process. A run counts once. This process
   * remembers the runs it spawned, so a row that failed to write does not lift the limit.
   */
  function todayCounts(now: number): Map<string, number> {
    const day = localDay(now);
    for (const [run, entry] of launchedHere) {
      if (localDay(entry.at) !== day) launchedHere.delete(run);
    }
    return runsTodayByRule(readRows(), now, launchedHere);
  }

  /**
   * Whether the runs file already holds a spawn or a start of this rule for this event that may have started claude. The spawning
   * row is written before claude starts, so a watcher that died after it left that row while its claim was still pending, and the
   * event is not run again. A failed start of this watcher closed its run with `spawned: false`, so its retry still runs.
   */
  function runOpenedFor(item: Queued): boolean {
    if (startTries.has(claimKeyOf(item))) return false;
    const rows = readRows();
    const spawned = spawnedRuns(rows);
    return rows.some(
      (row) =>
        (row.type === 'spawning' || row.type === 'started') &&
        row.ruleId === item.active.rule.id &&
        row.key === item.event.key &&
        spawned.has(row.run),
    );
  }

  function recordDelivered(key: string, now: number): void {
    try {
      recordEventDelivered(key, stateDir, now);
    } catch (error) {
      log(`[event-rules] cannot record the delivery of ${key}: ${messageOf(error)}`);
    }
  }

  function writeStatus(): void {
    mkdirSync(stateDir, { recursive: true });
    const repos: Record<string, { error: string; at: string }> = {};
    for (const [repo, entry] of repoErrors) repos[repo] = entry;
    const status: RuleStatus = { repos };
    atomicWriteJsonSync(statusFile, status);
  }

  function setRepoError(repo: string, error: string, at: number): void {
    repoErrors.set(repo, { error, at: new Date(at).toISOString() });
    writeStatus();
  }

  function clearRepoError(repo: string): void {
    if (!repoErrors.delete(repo)) return;
    writeStatus();
  }

  /** Drops the errors of the repositories that no enabled rule reads now. */
  function forgetRepoErrorsExcept(repos: ReadonlySet<string>): void {
    let changed = false;
    for (const repo of [...repoErrors.keys()]) {
      if (repos.has(repo)) continue;
      repoErrors.delete(repo);
      changed = true;
    }
    if (changed) writeStatus();
  }

  function removeItem(item: Queued): void {
    const index = queue.indexOf(item);
    if (index >= 0) queue.splice(index, 1);
  }

  /** The enabled rules that start a new session, by rule id. A session rule is named once and not run. */
  function activeRules(rules: EventRule[]): Map<string, Active> {
    const active = new Map<string, Active>();
    for (const rule of rules) {
      if (!rule.enabled || rule.enabledAt === undefined) continue;
      if (rule.target.kind !== 'new') {
        if (!announced.has(rule.name)) {
          announced.add(rule.name);
          log(`[event-rules] ${rule.name}: a rule that resumes a session is not run by the watcher`);
        }
        continue;
      }
      active.set(rule.id, { rule, target: rule.target, enabledMs: Date.parse(rule.enabledAt) });
    }
    return active;
  }

  function writeOutput(run: string, content: string): void {
    const dir = join(stateDir, 'rule-runs');
    mkdirSync(dir, { recursive: true });
    atomicWriteFileSync(ruleRunOutputFile(run, stateDir), content);
    const outputs = readdirSync(dir)
      .filter((name) => name.endsWith('.txt'))
      .map((name) => ({ name, mtime: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of outputs.slice(OUTPUTS_KEEP)) rmSync(join(dir, old.name), { force: true });
  }

  function truncatedRow(repo: string, kind: RuleEvent, at: number): void {
    const last = readRows().filter((row) => row.type === 'truncated' && row.repo === repo && row.kind === kind).pop();
    if (last?.type === 'truncated' && at - Date.parse(last.at) < DAY_MS) return;
    safeAppend({ type: 'truncated', at: new Date(at).toISOString(), repo, kind });
    log(`[event-rules] ${repo} ${kind}: More events than one read can hold; older ones were skipped.`);
  }

  /** One read of a repository, then the events that match its enabled rules are queued. */
  async function readRepo(repo: string, list: Active[]): Promise<void> {
    const state = repoStates.get(repo) ?? { events: createEventsState() };
    const readAt = clock();
    const floor = readAt - DAY_MS;
    const bound = (active: Active): number => Math.max(active.enabledMs, floor);
    const listSince = state.lastOkMs === undefined ? Math.min(...list.map(bound)) : state.lastOkMs - READ_OVERLAP_MS;
    const ciRules = list.filter((active) => CI_KINDS.has(active.rule.on));
    const ciSince = ciRules.length === 0 ? floor : Math.min(...ciRules.map(bound));
    const kinds = [...new Set(list.map((active) => active.rule.on))];

    let result: Awaited<ReturnType<typeof readRepoEvents>>;
    try {
      result = await readRepoEvents(repo, kinds, { list: listSince, ci: ciSince }, state.events, gh, 'watch', clock);
    } catch (error) {
      const reason = messageOf(error);
      setRepoError(repo, reason, readAt);
      log(`[event-rules] ${repo}: read failed: ${reason}`);
      return;
    }
    if (result.skipped) {
      log(`[event-rules] ${repo}: read skipped, the rate limit is low`);
      return;
    }

    repoStates.set(repo, { events: state.events, lastOkMs: readAt });
    clearRepoError(repo);
    for (const kind of result.truncated) truncatedRow(repo, kind, readAt);
    for (const active of list) {
      for (const event of result.events) {
        const at = Date.parse(event.at);
        if (at < active.enabledMs || at < floor) continue;
        if (mismatch(active.rule, event) !== null) continue;
        if (queue.some((item) => item.active.rule.id === active.rule.id && item.event.key === event.key)) continue;
        queue.push({ active, event });
      }
    }
  }

  async function createWorktree(target: NewTarget, event: RepoEvent, rule: string, short: string): Promise<string> {
    const remote = target.remote ?? 'origin';
    let sha = event.sha;
    if (sha === null) {
      const out = await git(target.cwd, ['ls-remote', remote, 'HEAD']);
      sha = out.split(/\s+/)[0] ?? '';
      if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) throw new Error('ls-remote printed no HEAD');
    }
    await git(target.cwd, ['-c', `core.hooksPath=${NULL_DEVICE}`, 'fetch', '--no-tags', remote, sha]);
    mkdirSync(worktreesDir, { recursive: true });
    const path = join(worktreesDir, `${rule}-${short}`);
    await git(target.cwd, ['-c', `core.hooksPath=${NULL_DEVICE}`, 'worktree', 'add', '-b', branchOf(rule, short), path, sha]);
    return path;
  }

  /**
   * Makes the copy of an edit session and starts claude in it. Resolves to null when the runner was closed during the copy:
   * nothing starts, and the copy is removed. Rejects when claude does not start, and the copy is removed too.
   */
  async function launch(item: Queued, run: string, short: string): Promise<Launched | null> {
    const { active, event } = item;
    const { rule, target } = active;
    const sessionId = randomUUID();
    let worktree: string | null = null;
    if (target.access === 'edit') {
      await requireGitHooksOff(target.cwd);
      if (closed) return null;
      worktree = await createWorktree(target, event, rule.name, short);
    }
    const copy = worktree;
    const discard = async (): Promise<void> => {
      if (copy === null) return;
      await discardCopy(target.cwd, copy, branchOf(rule.name, short)).catch((error: unknown) =>
        log(`[event-rules] ${rule.name}: cannot remove the copy of run ${short}: ${messageOf(error)}`),
      );
    };
    if (closed) {
      await discard();
      return null;
    }
    // The spawning row comes before claude starts: a watcher that dies after it does not run the event again. A failed write starts nothing.
    try {
      appendRow({ type: 'spawning', at: new Date(clock()).toISOString(), run, ruleId: rule.id, rule: rule.name, key: event.key });
    } catch (error) {
      await discard();
      throw new Error(`cannot write the runs file (${codeOrMessage(error)})`);
    }
    const cwd = worktree ?? target.cwd;
    const env = sessionEnv(target.access);
    const spawn: { pid?: number } = {};
    let onSpawned: () => void = () => undefined;
    let onFailed: (error: unknown) => void = () => undefined;
    const spawned = new Promise<void>((resolve, reject) => {
      onSpawned = resolve;
      onFailed = reject;
    });
    try {
      const invocation = (providerLib('settings.cjs') as SettingsLib).starterCommand(target.claude, claudeArgs(target, sessionId), {
        platform: process.platform,
        env,
      });
      const finished = runClaude({
        file: invocation.file,
        args: invocation.args,
        env,
        cwd,
        input: sessionInput(rule.prompt, event, target.access),
        timeoutMs: SESSION_LIMIT_MS,
        ownGroup: true,
        onSpawn: (child) => {
          spawn.pid = child.pid;
          child.once('spawn', () => onSpawned());
          child.once('error', (error) => onFailed(error));
        },
      });
      finished.then(
        () => onFailed(new Error('claude exited before it started')),
        (error: unknown) => onFailed(error),
      );
      await spawned;
      return { run, short, sessionId, cwd, worktree, pid: spawn.pid, finished };
    } catch (error) {
      await discard();
      throw new Error(`cannot start claude (${codeOrMessage(error)})`);
    }
  }

  /** Sends a notice that a run failed. */
  function notifyFailure(rule: string, subject: string, reason: string): void {
    void notify(`Rule ${rule} failed for ${subject}: ${reason}. Details: omc event-rules runs`).catch((error: unknown) =>
      log(`[event-rules] notice not sent: ${messageOf(error)}`),
    );
  }

  /**
   * A start that failed: its run is closed with a `done` row that says claude did not start, the claim is released, and after
   * START_TRIES the event is failed.
   */
  function startFailed(item: Queued, key: string, run: string, reason: string): void {
    releaseEventId(key, stateDir, clock());
    safeAppend({ type: 'done', at: new Date(clock()).toISOString(), run, ok: false, reason, spawned: false });
    const tries = (startTries.get(key) ?? 0) + 1;
    log(`[event-rules] ${item.active.rule.name}: cannot start for ${subjectOf(item.event)}: ${reason} (try ${tries} of ${START_TRIES})`);
    if (tries < START_TRIES) {
      startTries.set(key, tries);
      return;
    }
    startTries.delete(key);
    removeItem(item);
    recordDelivered(key, clock());
    const at = new Date(clock()).toISOString();
    safeAppend({ type: 'failed', at, ruleId: item.active.rule.id, rule: item.active.rule.name, key: item.event.key, reason });
    notifyFailure(item.active.rule.name, subjectOf(item.event), reason);
  }

  function complete(session: Session, outcome: Outcome & { readonly raw?: string }): void {
    if (session.finished) return;
    session.finished = true;
    running.delete(session.run);
    // The group of a finished leader stays only while it has members; Windows has no group to outlive its leader.
    if (session.pid !== undefined && (process.platform === 'win32' || !groupAlive(session.pid))) groups.delete(session.pid);
    const reason = closing && !outcome.ok ? 'stopped' : outcome.reason;
    const at = new Date(clock()).toISOString();
    const short = session.run.slice(0, 8);
    try {
      writeOutput(session.run, outcome.ok ? outcome.text : (outcome.raw ?? ''));
    } catch (error) {
      log(`[event-rules] cannot write the output of run ${short}: ${messageOf(error)}`);
    }
    safeAppend({
      type: 'done',
      at,
      run: session.run,
      ok: outcome.ok,
      ...(outcome.costUsd === undefined ? {} : { costUsd: outcome.costUsd }),
      reason: outcome.ok ? null : reason,
      spawned: true,
    });
    if (outcome.ok) {
      log(`[event-rules] ${session.rule}: run ${short} finished`);
      return;
    }
    log(`[event-rules] ${session.rule}: run ${short} failed: ${reason}`);
    if (reason === 'stopped') return;
    notifyFailure(session.rule, session.subject, reason);
  }

  /** Starts one session for a queued event. */
  async function startRun(item: Queued, key: string): Promise<void> {
    const run = randomUUID();
    const short = run.slice(0, 8);
    // The copying row comes before the copy. It blocks nothing: a run that stops or fails during the copy is started again.
    safeAppend({
      type: 'copying',
      at: new Date(clock()).toISOString(),
      run,
      ruleId: item.active.rule.id,
      rule: item.active.rule.name,
      key: item.event.key,
    });
    let launched: Launched | null;
    try {
      launched = await launch(item, run, short);
    } catch (error) {
      startFailed(item, key, run, messageOf(error));
      return;
    }
    if (launched === null) {
      releaseEventId(key, stateDir, clock());
      removeItem(item);
      safeAppend({ type: 'done', at: new Date(clock()).toISOString(), run, ok: false, reason: 'stopped', spawned: false });
      return;
    }
    const { active, event } = item;
    const { sessionId, cwd, worktree, pid, finished } = launched;
    const now = clock();
    const start = pid === undefined ? null : getProcessStartIdentitySync(pid);
    const session: Session = { run, rule: active.rule.name, subject: subjectOf(event), pid, finished: false };
    running.set(run, session);
    if (pid !== undefined) groups.set(pid, { pid, start });
    if (pid !== undefined && start === null) {
      log(`[event-rules] ${active.rule.name}: cannot read the start of pid ${pid}; run ${short} is recorded without an identity`);
    }
    void finished.then(
      (result) => complete(session, outcomeOf(result)),
      (error: unknown) => complete(session, failedOutcome(`cannot run claude (${codeOrMessage(error)})`)),
    );
    removeItem(item);
    startTries.delete(key);
    launchedHere.set(run, { ruleId: active.rule.id, at: now });
    safeAppend({
      type: 'started',
      at: new Date(now).toISOString(),
      run,
      ruleId: active.rule.id,
      rule: active.rule.name,
      key: event.key,
      title: event.title,
      sessionId,
      cwd,
      worktree,
      pid: pid ?? null,
      start,
    });
    recordDelivered(key, now);
    log(`[event-rules] ${active.rule.name}: started run ${short} for ${session.subject}`);
  }

  /**
   * Runs of an earlier watcher. A run whose group is live within the time limit still counts against MAX_SESSIONS; a run whose
   * identity cannot be read while its leader lives stays open until the next check; a run past the time limit is killed and reported.
   */
  function settleOrphans(now: number): void {
    for (const orphan of [...orphans]) {
      const { member } = orphan;
      if (member === null) {
        finishOrphan(orphan, 'stopped', now);
        continue;
      }
      const ownership = ownershipOf(member);
      if (ownership === 'unknown') continue;
      if (ownership === 'foreign') {
        finishOrphan(orphan, 'stopped', now);
        continue;
      }
      if (now - orphan.at < SESSION_LIMIT_MS) continue;
      signalGroup(member.pid, 'SIGKILL');
      const reason = `timed out after ${SESSION_LIMIT_MS / 60_000} min`;
      finishOrphan(orphan, reason, now);
      notifyFailure(orphan.rule, orphan.key, reason);
    }
  }

  /** Closes an orphan with a `done` row. `spawned` comes from its rows: a run with a spawning row may have started claude. */
  function finishOrphan(orphan: Orphan, reason: string, now: number): void {
    orphans.splice(orphans.indexOf(orphan), 1);
    log(`[event-rules] ${orphan.rule}: run ${orphan.run.slice(0, 8)} of an earlier watcher ended: ${reason}`);
    safeAppend({ type: 'done', at: new Date(now).toISOString(), run: orphan.run, ok: false, reason, spawned: orphan.spawned });
  }

  /** Forgets the groups of finished sessions that have no member left. The groups of running sessions and unverified groups are kept. */
  function pruneGroups(): void {
    const busy = new Set([...running.values()].map((session) => session.pid));
    for (const member of [...groups.values()]) {
      if (busy.has(member.pid) || ownershipOf(member) !== 'foreign') continue;
      groups.delete(member.pid);
    }
  }

  async function drain(): Promise<void> {
    queue.sort((a, b) => Date.parse(a.event.at) - Date.parse(b.event.at) || a.event.key.localeCompare(b.event.key));
    for (const item of [...queue]) {
      if (closed || running.size + orphans.length >= MAX_SESSIONS) return;
      const now = clock();
      if (Date.parse(item.event.at) < now - DAY_MS) {
        removeItem(item);
        continue;
      }
      const { id, name, maxRunsPerDay } = item.active.rule;
      if ((todayCounts(now).get(id) ?? 0) >= maxRunsPerDay) continue;
      const key = claimKeyOf(item);
      const claim = claimEventId(key, stateDir, now);
      if (claim === 'delivered') {
        removeItem(item);
        continue;
      }
      // Busy: another writer holds the claim. The event stays queued until that claim is released or expires.
      if (claim === 'busy') continue;
      if (runOpenedFor(item)) {
        recordDelivered(key, now);
        removeItem(item);
        log(`[event-rules] ${name}: ${subjectOf(item.event)} already has a run in the runs file; it is not started again`);
        continue;
      }
      await startRun(item, key);
    }
  }

  async function runTick(): Promise<void> {
    settleOrphans(clock());
    pruneGroups();
    let rules: EventRule[];
    try {
      rules = listRules(file).rules;
    } catch (error) {
      log(`[event-rules] rules file cannot be read: ${messageOf(error)}`);
      return;
    }
    const active = activeRules(rules);
    for (const item of [...queue]) {
      const current = active.get(item.active.rule.id);
      if (current?.enabledMs !== item.active.enabledMs) removeItem(item);
    }
    const byRepo = new Map<string, Active[]>();
    for (const entry of active.values()) {
      const list = byRepo.get(entry.rule.repo) ?? [];
      list.push(entry);
      byRepo.set(entry.rule.repo, list);
    }
    forgetRepoErrorsExcept(new Set(byRepo.keys()));
    for (const [repo, list] of byRepo) {
      if (closed) return;
      await readRepo(repo, list);
    }
    if (!closed) await drain();
  }

  function tick(): Promise<void> {
    if (closed) return Promise.resolve();
    if (!inTick) {
      inTick = runTick()
        .catch((error: unknown) => log(`[event-rules] tick failed: ${messageOf(error)}`))
        .finally(() => {
          inTick = undefined;
        });
    }
    return inTick;
  }

  /**
   * Signals the group of a run. A session of this watcher whose leader has not ended is signaled without reading its identity;
   * any other group only while its identity still matches.
   */
  function signalRun(member: Member, signal: NodeJS.Signals): void {
    const live = [...running.values()].some((session) => session.pid === member.pid);
    if (!live && ownershipOf(member) !== 'own') return;
    signalGroup(member.pid, signal);
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    closing = true;
    if (inTick) await inTick;
    for (const member of groups.values()) signalRun(member, 'SIGTERM');
    if (groups.size > 0) await sleep(STOP_GRACE_MS);
    for (const member of groups.values()) signalRun(member, 'SIGKILL');
    await waitUntil(() => running.size === 0, STOP_WAIT_MS);
    for (const session of [...running.values()]) complete(session, failedOutcome('stopped'));
  }

  return { tick, close };
}
