/**
 * The engine of event rules. Each tick reads the repositories of the enabled rules, queues the events that match them, and starts one
 * `claude -p` session per queued event. What may start, and which runs have ended, is decided by the run journal (journal.ts); this
 * module acts on those decisions. tick() never waits for a session to end; close() stops the sessions still running. Only rules that
 * start a new session run here; a rule that resumes a session has its events written to the inbox of that session.
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { cleanHostText, untrustedEnvelope } from '../../../scripts/lib/context-text-sanitize.mjs';
import { providerLib } from '../../../scripts/lib/provider-lib.mjs';
import { ISOLATED_ARGS } from '../../a2a/claude-run.js';
import { wakeEnv } from '../../cli/commands/cron-wake.js';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { type ClaudeOnce, type ClaudeOnceResult, runClaudeOnce } from '../../lib/claude-once.js';
import { getProcessStartIdentitySync } from '../../platform/process-utils.js';
import { type GhRunner, runGh } from '../pr-watch/gh.js';
import { eventWatchStateDir } from '../event-watch/paths.js';
import {
  type Admission,
  admission,
  createJournal,
  EVENT_MAX_AGE_MS,
  type EventRef,
  eventId,
  eventState,
  failedDeliveries,
  failedStarts,
  needsNotice,
  openRuns,
  type RuleRow,
  type RuleRun,
  type RuleState,
  type RunEnd,
  ruleRunsFile,
  SESSION_LIMIT_MS,
  settleRun,
  START_TRIES,
} from './journal.js';
import { createEventsState, type EventsState, readRepoEvents } from './github-events.js';
import { addMessage, markNoticed, peekMessages, sessionListening } from './inbox.js';
import { mismatch } from './match.js';
import { groupAlive, type ProcessId, type ProcessState, processState, signalGroup } from './processes.js';
import { createRepoStatus, ruleStatusFile, unreadGap } from './repo-status.js';
import { eventRulesFile, listRules } from './rules.js';
import { ruleNotice } from './notice.js';
import type { EventRule, RepoEvent, RuleEvent } from './types.js';

type NewTarget = Extract<EventRule['target'], { kind: 'new' }>;

interface SettingsLib {
  starterCommand(program: string, args: string[], options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv }): { file: string; args: string[] };
}

const DAY_MS = 24 * 60 * 60_000;
/** A read after the last good one starts this long before it, so an event that was not yet visible is still caught. */
const READ_OVERLAP_MS = 10 * 60_000;
const STOP_GRACE_MS = 5_000;
const STOP_WAIT_MS = 2_000;
/** How many expired events the notice names. The rest are counted. */
const EXPIRED_LISTED = 10;
const OUTPUTS_KEEP = 50;
const TITLE_MAX = 200;
/** How long a message waits in the inbox of a session that is not listening before its rule notices it. */
const NOTICE_WAIT_MS = 2 * 60_000;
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

export function ruleRunOutputFile(run: string, dir: string = eventWatchStateDir()): string {
  return join(dir, 'rule-runs', `${run}.txt`);
}

export interface RuleRunnerOptions {
  log: (line: string) => void;
  /** The rules file. Default: eventRulesFile(). */
  file?: string;
  /** The runs journal, the status and the worktrees live here. Default: eventWatchStateDir(). */
  stateDir?: string;
  /** The gh runner. Default: runGh. */
  gh?: GhRunner;
  /** Starts one claude run. Default: runClaudeOnce. */
  runClaude?: (run: ClaudeOnce) => Promise<ClaudeOnceResult>;
  /** Sends a notice. Default: ruleNotice. */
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

/** An enabled rule, with the time it was enabled. */
interface Watch {
  readonly rule: EventRule;
  readonly enabledMs: number;
}

/** An enabled rule that starts a new session. */
interface Active extends Watch {
  readonly target: NewTarget;
}

interface Queued {
  readonly active: Active;
  readonly event: RepoEvent;
}

/** A message for a session whose write failed. It waits for the next tick, and is not written again from a read meanwhile. */
interface Undelivered {
  readonly watch: Watch;
  readonly sessionId: string;
  readonly event: RepoEvent;
}

/** A run as the journal names it: its run id and the event it runs for. */
type RunRef = EventRef & { readonly run: string };

interface Session {
  readonly ref: RunRef;
  readonly pid: number | undefined;
  /** The leader of the session: `exited` turns true when the leader ends, while its group may still have members. */
  readonly leader: { exited: boolean };
  finished: boolean;
}

interface Launched {
  readonly sessionId: string;
  readonly cwd: string;
  readonly worktree: string | null;
  readonly pid: number | undefined;
  readonly leader: { exited: boolean };
  readonly finished: Promise<ClaudeOnceResult>;
}

/** A launch that did not start claude, and the reason the run is cancelled with. */
interface Skipped {
  readonly skipped: string;
}

interface Outcome {
  readonly ok: boolean;
  readonly text: string;
  readonly costUsd?: number;
  readonly reason: string | null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function codeOrMessage(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  return code ?? messageOf(error);
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function subjectOf(event: RepoEvent): string {
  if (event.number !== null) return `#${event.number}`;
  if (event.sha !== null) return `${event.kind} ${event.sha.slice(0, 7)}`;
  return event.kind;
}

/** The text of an event in an inbox message: its subject, kind and title. */
function eventTextOf(event: RepoEvent): string {
  return `${subjectOf(event)} ${event.kind}: ${cleanHostText(event.title, TITLE_MAX)}`;
}

function eventRefOf(item: Queued): EventRef {
  return { ruleId: item.active.rule.id, rule: item.active.rule.name, key: item.event.key, subject: subjectOf(item.event) };
}

function refOfRun(run: RuleRun): RunRef {
  return { run: run.run, ruleId: run.ruleId, rule: run.rule, key: run.key, subject: run.subject };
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

/** The state of the watcher that opened a run. This process holds no run that it did not start, so its own pid on a run it does not hold is dead. */
function watcherStateOf(run: RuleRun): ProcessState {
  if (run.watcher?.pid === process.pid) return 'dead';
  return processState(run.watcher, false);
}

/** The state of the claude process of a run, as its started row names it. The session is a group, so its members count. */
function claudeStateOf(run: RuleRun): ProcessState {
  const started = run.started;
  if (started === null) return processState(null, true);
  const id = started.pid === null ? null : { pid: started.pid, start: started.start };
  return processState(id, true, Date.parse(started.at));
}

/** The engine: state lives in the closure, so each runner owns its queue, sessions and status. Creating one reads and writes nothing. */
export function createRuleRunner(options: RuleRunnerOptions): RuleRunner {
  const { log } = options;
  const file = options.file ?? eventRulesFile();
  const stateDir = options.stateDir ?? eventWatchStateDir();
  const gh = options.gh ?? runGh;
  const runClaude = options.runClaude ?? runClaudeOnce;
  const notify = options.notify ?? ((text: string) => ruleNotice(text, log));
  const clock = options.clock ?? Date.now;
  const runsFile = ruleRunsFile(stateDir);
  const worktreesDir = join(stateDir, 'worktrees');
  const journal = createJournal({ dir: stateDir, clock, log });
  const status = createRepoStatus(ruleStatusFile(stateDir), log);

  const repoStates = new Map<string, { events: EventsState; lastOkMs?: number }>();
  /** The events waiting for a session, oldest first when started. */
  const queue: Queued[] = [];
  /** The messages for sessions whose write failed, by event id. Each is tried again on the next tick, until its tries run out. */
  const undelivered = new Map<string, Undelivered>();
  /** The runs this process holds, by run id: a null session is a copy that has not started claude yet. */
  const mine = new Map<string, Session | null>();
  /** The sessions still running, by run id. */
  const running = new Map<string, Session>();
  /** The process groups of this process's sessions, by leader pid. A group whose leader has ended stays while it has members. */
  const groups = new Map<number, ProcessId>();
  /** Runs that are ending: their notices and rows. close() waits for them. */
  const ending = new Set<Promise<void>>();
  /** The runs file faults in force. The owner is told once when a fault begins, and once more when a success ends it. */
  const faults = new Set<'read' | 'written'>();
  let closed = false;
  let closing = false;
  let inTick: Promise<void> | undefined;

  function track(work: Promise<void>): void {
    const settled: Promise<void> = work
      .catch((error: unknown) => log(`[event-rules] run end failed: ${messageOf(error)}`))
      .finally(() => ending.delete(settled));
    ending.add(settled);
  }

  /** Sends a notice. A notice that fails is logged, and the run it tells about is closed all the same. */
  async function tell(text: string): Promise<void> {
    try {
      await notify(text);
    } catch (error) {
      log(`[event-rules] notice not sent: ${messageOf(error)}`);
    }
  }

  /** The runs file cannot be read or written. Nothing starts while it cannot: the journal decides, and a failed decision starts nothing. */
  function pause(what: 'read' | 'written', reason: string): void {
    log(`[event-rules] ${runsFile} cannot be ${what}: ${reason}`);
    if (faults.has(what)) return;
    faults.add(what);
    track(tell(`Rule sessions are paused: ${runsFile} cannot be ${what} (${reason}).`));
  }

  /** A success ends a fault in force. The owner is told once, when the last fault in force ends, that the runs file works again. */
  function resume(what: 'read' | 'written'): void {
    if (!faults.delete(what) || faults.size > 0) return;
    track(tell(`Rule sessions are running again: ${runsFile} can be ${what} again.`));
  }

  /**
   * Writes the waiting rows. A backlog the file takes again ends the write fault it waited for; a backlog it still refuses starts one.
   * Returns false when rows still wait.
   */
  function flushWaiting(): boolean {
    const report = journal.flushReport();
    if (report === 'waiting') pause('written', 'earlier rows are still waiting');
    if (report === 'wrote') resume('written');
    return report !== 'waiting';
  }

  /**
   * Writes the rows after the waiting ones. A row written on its own ends no fault: a fault ends when the file takes its backlog again,
   * or when a copy or a spawn is written.
   */
  function writeRows(rows: readonly RuleRow[]): void {
    if (journal.flushReport() === 'wrote') resume('written');
    journal.write(rows);
  }

  /**
   * Writes the rows that concern an event: delivered, gap, truncated and expired. Unlike writeRows, these rows end a write fault on their own:
   * once the file takes them, with whatever backlog they follow, it runs again.
   */
  function writeEventRows(rows: readonly RuleRow[]): void {
    if (journal.write(rows)) resume('written');
  }

  function readState(): RuleState | null {
    try {
      const state = journal.read();
      resume('read');
      return state;
    } catch (error) {
      pause('read', messageOf(error));
      return null;
    }
  }

  /** This process as the watcher of the copies it makes. */
  function selfId(): ProcessId {
    return { pid: process.pid, start: getProcessStartIdentitySync(process.pid) };
  }

  /** The not-started runs of the event before this one. An unreadable file counts as the last try, so a notice is not lost. */
  function earlierFailedStarts(ref: RunRef): number {
    try {
      return failedStarts(journal.read(), ref);
    } catch {
      return START_TRIES - 1;
    }
  }

  /**
   * Closes a run. Its notice goes first, when its end calls for one, so no run is closed without the notice it owes; then its `done`
   * row. A row that cannot be written waits for the next flush.
   */
  async function endRun(ref: RunRef, end: RunEnd, reason: string | null, costUsd?: number): Promise<void> {
    const earlier = end === 'not-started' ? earlierFailedStarts(ref) : 0;
    if (needsNotice(end, earlier)) {
      await tell(`Rule ${ref.rule} failed for ${ref.subject}: ${reason ?? end}. Details: omc event-rules runs`);
    }
    writeRows([{ type: 'done', at: iso(clock()), run: ref.run, end, reason, ...(costUsd === undefined ? {} : { costUsd }) }]);
    mine.delete(ref.run);
  }

  function removeItem(item: Queued): void {
    const index = queue.indexOf(item);
    if (index >= 0) queue.splice(index, 1);
  }

  /** Whether the rule is still enabled with the enable time the event was queued for. A rules file that cannot be read counts as on. */
  function ruleStillOn(watch: Watch): boolean {
    try {
      const current = listRules(file).rules.find((rule) => rule.id === watch.rule.id);
      return current?.enabled === true && current.enabledAt !== undefined && Date.parse(current.enabledAt) === watch.enabledMs;
    } catch {
      return true;
    }
  }

  /** The enabled rules, by rule id. Both kinds are read; the events of a rule that starts a new session are queued, the others are delivered. */
  function activeRules(rules: EventRule[]): Map<string, Watch> {
    const active = new Map<string, Watch>();
    for (const rule of rules) {
      if (!rule.enabled || rule.enabledAt === undefined) continue;
      active.set(rule.id, { rule, enabledMs: Date.parse(rule.enabledAt) });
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

  /** When the runs file last recorded a truncated read of this repository and kind. An unreadable file has none; the tick reports it. */
  function lastTruncatedAt(repo: string, kind: RuleEvent): number | undefined {
    let rows: RuleRow[];
    try {
      rows = journal.rows();
    } catch {
      return undefined;
    }
    let last: number | undefined;
    for (const row of rows) {
      if (row.type !== 'truncated' || row.repo !== repo || row.kind !== kind) continue;
      const at = Date.parse(row.at);
      if (last === undefined || at > last) last = at;
    }
    return last;
  }

  /** A read that held more events than it can carry: one notice a day per repository and kind, then its row. */
  async function truncatedNotice(repo: string, kind: RuleEvent, at: number): Promise<void> {
    const last = lastTruncatedAt(repo, kind);
    if (last !== undefined && at - last < DAY_MS) return;
    await tell(`${repo} ${kind}: more events than one read can hold; older ones were skipped. Details: omc event-rules runs`);
    writeEventRows([{ type: 'truncated', at: iso(at), repo, kind }]);
    log(`[event-rules] ${repo} ${kind}: more events than one read can hold; older ones were skipped`);
  }

  /**
   * One try to write an event that matches a rule which resumes a session to the inbox of that session, then the delivered row. The message
   * id is the event id, so a repeated write after a failure adds nothing. An event the journal holds as delivered or closed is left alone.
   * A failed try writes an undelivered row and waits for the next tick; the last try that fails ends the event with a notice.
   */
  async function deliver(item: Undelivered, state: RuleState): Promise<void> {
    const { watch, sessionId, event } = item;
    const ref: EventRef = { ruleId: watch.rule.id, rule: watch.rule.name, key: event.key, subject: subjectOf(event) };
    const id = eventId(ref);
    if (eventState(state, ref) !== 'free') {
      undelivered.delete(id);
      return;
    }
    // Checked right before the write: a rule removed while this tick ran must not leave a message in the inbox.
    if (!ruleStillOn(watch)) {
      undelivered.delete(id);
      return;
    }
    try {
      addMessage(sessionId, { id, rule: watch.rule.name, prompt: watch.rule.prompt, event: eventTextOf(event) }, stateDir);
    } catch (error) {
      const reason = messageOf(error);
      log(`[event-rules] ${watch.rule.name}: cannot write the message for session ${sessionId}: ${reason}`);
      writeEventRows([{ type: 'undelivered', at: iso(clock()), reason, ...ref }]);
      if (failedDeliveries(state, ref) + 1 < START_TRIES) {
        undelivered.set(id, item);
        return;
      }
      undelivered.delete(id);
      await tell(`Rule ${ref.rule} failed for ${ref.subject}: the message for session ${sessionId} was not written: ${reason}. Details: omc event-rules runs`);
      return;
    }
    undelivered.delete(id);
    writeEventRows([{ type: 'delivered', at: iso(clock()), ...ref }]);
  }

  /** Tries again the messages whose write failed. A message of a rule that is off or was removed is dropped. */
  async function retryUndelivered(active: Map<string, Watch>): Promise<void> {
    for (const [id, item] of [...undelivered]) {
      if (closed) return;
      if (active.get(item.watch.rule.id)?.enabledMs !== item.watch.enabledMs) {
        undelivered.delete(id);
        continue;
      }
      const state = readState();
      if (state === null) return;
      await deliver(item, state);
    }
  }

  /**
   * Sends one notice for each message that waits, unread, in the inbox of a session that is not listening, once it has waited
   * NOTICE_WAIT_MS. The message is marked first, and only a message that was marked is noticed, so each message gets one notice.
   */
  async function noticeWaiting(active: Map<string, Watch>): Promise<void> {
    for (const { rule } of active.values()) {
      if (rule.target.kind !== 'session') continue;
      const sessionId = rule.target.sessionId;
      try {
        if (sessionListening(sessionId)) continue;
        for (const message of peekMessages(sessionId, stateDir)) {
          if (message.noticedAt !== undefined || clock() - Date.parse(message.addedAt) < NOTICE_WAIT_MS) continue;
          if (!markNoticed(sessionId, message.id, iso(clock()), stateDir)) continue;
          await tell(`Rule ${message.rule}: ${message.event}. The session is not listening; it gets this at its next prompt.`);
        }
      } catch (error) {
        log(`[event-rules] ${rule.name}: cannot read the inbox of session ${sessionId}: ${messageOf(error)}`);
      }
    }
  }

  /** One read of a repository, then the events that match its enabled rules are queued, or delivered to a session's inbox. */
  async function readRepo(repo: string, list: Watch[]): Promise<void> {
    const state = repoStates.get(repo) ?? { events: createEventsState() };
    const readAt = clock();
    const floor = readAt - EVENT_MAX_AGE_MS;
    const bound = (watch: Watch): number => Math.max(watch.enabledMs, floor);
    const listSince = state.lastOkMs === undefined ? Math.min(...list.map(bound)) : state.lastOkMs - READ_OVERLAP_MS;
    const ciRules = list.filter((active) => CI_KINDS.has(active.rule.on));
    const ciSince = ciRules.length === 0 ? floor : Math.min(...ciRules.map(bound));
    const kinds = [...new Set(list.map((active) => active.rule.on))];

    let result: Awaited<ReturnType<typeof readRepoEvents>>;
    try {
      result = await readRepoEvents(repo, kinds, { list: listSince, ci: ciSince }, state.events, gh, 'watch', clock);
    } catch (error) {
      const reason = messageOf(error);
      status.readFailed(repo, reason, readAt);
      log(`[event-rules] ${repo}: read failed: ${reason}`);
      return;
    }
    if (result.skipped) {
      log(`[event-rules] ${repo}: read skipped, the rate limit is low`);
      return;
    }

    const journalState = list.some((watch) => watch.rule.target.kind === 'session') ? readState() : null;
    for (const watch of list) {
      const { rule, enabledMs } = watch;
      const target = rule.target;
      for (const event of result.events) {
        const at = Date.parse(event.at);
        if (at < enabledMs || at < floor) continue;
        if (mismatch(rule, event) !== null) continue;
        if (target.kind === 'session') {
          if (journalState !== null && !undelivered.has(eventId({ ruleId: rule.id, key: event.key }))) {
            await deliver({ watch, sessionId: target.sessionId, event }, journalState);
          }
          continue;
        }
        if (queue.some((item) => item.active.rule.id === rule.id && item.event.key === event.key)) continue;
        queue.push({ active: { rule, enabledMs, target }, event });
      }
    }

    const gap = unreadGap(state.lastOkMs ?? status.lastReadMs(repo), list.map((active) => active.enabledMs), readAt);
    if (gap !== null) {
      await tell(
        `GitHub events of ${repo} between ${iso(gap.from)} and ${iso(gap.to)} were not read. Matching events of that time start no rule session. Details: omc event-rules runs`,
      );
      writeEventRows([{ type: 'gap', at: iso(readAt), repo, from: iso(gap.from), to: iso(gap.to) }]);
    }
    for (const kind of result.truncated) await truncatedNotice(repo, kind, readAt);

    repoStates.set(repo, { events: state.events, lastOkMs: readAt });
    status.readOk(repo, readAt, gap !== null);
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
   * Makes the copy of an edit session and starts claude in it. Resolves to a skip, with its reason, when nothing may start: the runner
   * was closed, the rule was disabled during the copy, or the run was closed before claude. The copy is removed then. Rejects when
   * claude does not start, and the copy is removed too.
   */
  async function launch(item: Queued, run: string, short: string): Promise<Launched | Skipped> {
    const { active, event } = item;
    const { rule, target } = active;
    const sessionId = randomUUID();
    let worktree: string | null = null;
    if (target.access === 'edit') {
      await requireGitHooksOff(target.cwd);
      if (closed) return { skipped: 'stopped' };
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
      return { skipped: 'stopped' };
    }
    if (!ruleStillOn(active)) {
      await discard();
      return { skipped: 'the rule was disabled or removed during the copy' };
    }
    // The spawning row comes before claude starts: a watcher that dies after it does not run the event again. A row that cannot
    // be written starts nothing, and the event waits.
    const spawning: Extract<RuleRow, { type: 'spawning' }> = { type: 'spawning', at: iso(clock()), run, ...eventRefOf(item) };
    let committed: boolean;
    try {
      committed = journal.commitSpawn(spawning);
    } catch (error) {
      pause('written', messageOf(error));
      await discard();
      return { skipped: `cannot write the runs file (${messageOf(error)})` };
    }
    if (!committed) {
      await discard();
      return { skipped: 'the run was already closed' };
    }
    resume('written');
    const cwd = worktree ?? target.cwd;
    const env = sessionEnv(target.access);
    const spawn: { pid?: number; exited: boolean } = { exited: false };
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
          child.once('exit', () => {
            spawn.exited = true;
          });
        },
      });
      finished.then(
        () => onFailed(new Error('claude exited before it started')),
        (error: unknown) => onFailed(error),
      );
      await spawned;
      return { sessionId, cwd, worktree, pid: spawn.pid, leader: spawn, finished };
    } catch (error) {
      await discard();
      throw new Error(`cannot start claude (${codeOrMessage(error)})`);
    }
  }

  /**
   * Starts one session for a queued event whose copying row is written. The run is held in `mine` until its end is written; a start
   * that fails, or is cancelled, closes the run with the matching end and leaves the event queued.
   */
  async function startRun(item: Queued, run: string): Promise<void> {
    const short = run.slice(0, 8);
    const eventRef = eventRefOf(item);
    const ref: RunRef = { ...eventRef, run };
    mine.set(run, null);
    let launched: Launched | Skipped;
    try {
      launched = await launch(item, run, short);
    } catch (error) {
      const reason = messageOf(error);
      log(`[event-rules] ${item.active.rule.name}: cannot start for ${eventRef.subject}: ${reason}`);
      await endRun(ref, 'not-started', reason);
      return;
    }
    if ('skipped' in launched) {
      log(`[event-rules] ${item.active.rule.name}: run ${short} did not start: ${launched.skipped}`);
      await endRun(ref, 'cancelled', launched.skipped);
      return;
    }
    const { sessionId, cwd, worktree, pid, finished, leader } = launched;
    const now = clock();
    const start = pid === undefined ? null : getProcessStartIdentitySync(pid);
    const session: Session = { ref, pid, leader, finished: false };
    mine.set(run, session);
    running.set(run, session);
    if (pid !== undefined) groups.set(pid, { pid, start });
    if (pid !== undefined && start === null) {
      log(`[event-rules] ${item.active.rule.name}: cannot read the start of pid ${pid}; run ${short} is recorded without an identity`);
    }
    writeRows([
      {
        type: 'started',
        at: iso(now),
        run,
        ...eventRef,
        title: item.event.title,
        sessionId,
        cwd,
        worktree,
        pid: pid ?? null,
        start,
      },
    ]);
    removeItem(item);
    void finished.then(
      (result) => complete(session, outcomeOf(result)),
      (error: unknown) => complete(session, failedOutcome(`cannot run claude (${codeOrMessage(error)})`)),
    );
    log(`[event-rules] ${item.active.rule.name}: started run ${short} for ${eventRef.subject}`);
  }

  /** Ends a session whose claude has finished: its output, then its end. */
  function complete(session: Session, outcome: Outcome & { readonly raw?: string }): void {
    if (session.finished) return;
    session.finished = true;
    const { run } = session.ref;
    running.delete(run);
    // The group of a finished leader stays only while it has members; Windows has no group to outlive its leader.
    if (session.pid !== undefined && (process.platform === 'win32' || !groupAlive(session.pid))) groups.delete(session.pid);
    const reason = closing && !outcome.ok ? 'stopped' : outcome.reason;
    const end: RunEnd = outcome.ok ? 'ok' : reason === 'stopped' ? 'stopped' : 'failed';
    const short = run.slice(0, 8);
    try {
      writeOutput(run, outcome.ok ? outcome.text : (outcome.raw ?? ''));
    } catch (error) {
      log(`[event-rules] cannot write the output of run ${short}: ${messageOf(error)}`);
    }
    if (outcome.ok) log(`[event-rules] ${session.ref.rule}: run ${short} finished`);
    else log(`[event-rules] ${session.ref.rule}: run ${short} ${end}: ${reason}`);
    track(endRun(session.ref, end, outcome.ok ? null : reason, outcome.costUsd));
  }

  /**
   * Runs that no session of this process holds: their watcher and claude decide, by the journal's rules, whether they end. A run
   * that ends with a kill is signaled first.
   */
  async function settleOpenRuns(state: RuleState, now: number): Promise<void> {
    for (const run of openRuns(state)) {
      if (mine.has(run.run)) continue;
      const settlement = settleRun(run, watcherStateOf(run), () => claudeStateOf(run), now);
      if (settlement.kind === 'hold') continue;
      const pid = run.started?.pid ?? null;
      if (settlement.kill && pid !== null) signalGroup(pid, 'SIGKILL');
      // `stopped` is silent, and is kept for a watcher's own stop. An earlier watcher's run whose session ended leaves no result to
      // report, so it ends `unknown`, which is noticed.
      const end: RunEnd = settlement.end === 'stopped' ? 'unknown' : settlement.end;
      log(`[event-rules] ${run.rule}: run ${run.run.slice(0, 8)} of an earlier watcher ended ${end}: ${settlement.reason}`);
      await endRun(refOfRun(run), end, settlement.reason);
    }
  }

  /** Forgets the groups of finished sessions that have no member left. Those of running sessions, and unverified ones, are kept. */
  function pruneGroups(): void {
    const busy = new Set([...running.values()].map((session) => session.pid));
    for (const member of [...groups.values()]) {
      if (busy.has(member.pid) || processState(member, true) !== 'dead') continue;
      groups.delete(member.pid);
    }
  }

  /** Removes from the queue the queued copies of the events. */
  function removeEvents(refs: readonly EventRef[]): void {
    const ids = new Set(refs.map((ref) => eventId(ref)));
    for (const item of [...queue]) {
      if (ids.has(eventId(eventRefOf(item)))) removeItem(item);
    }
  }

  /**
   * Events that waited a day without a session expire: the queued ones, and those a waiting row names. An event expires only while it
   * is free, and only when its rule is still enabled for it. One notice names them; the rows follow.
   */
  async function expire(state: RuleState, active: Map<string, Watch>): Promise<void> {
    const now = clock();
    const found = new Map<string, { ref: EventRef; eventAt: number }>();
    for (const item of queue) {
      const ref = eventRefOf(item);
      found.set(eventId(ref), { ref, eventAt: Date.parse(item.event.at) });
    }
    for (const row of state.waiting.values()) {
      const ref: EventRef = { ruleId: row.ruleId, rule: row.rule, key: row.key, subject: row.subject };
      found.set(eventId(ref), { ref, eventAt: Date.parse(row.eventAt) });
    }
    const expired = [...found.values()].filter(({ ref, eventAt }) => {
      const current = active.get(ref.ruleId);
      return (
        current !== undefined &&
        current.enabledMs <= eventAt &&
        eventAt < now - EVENT_MAX_AGE_MS &&
        eventState(state, ref) === 'free'
      );
    });
    if (expired.length === 0) return;
    removeEvents(expired.map(({ ref }) => ref));
    const names = expired.slice(0, EXPIRED_LISTED).map(({ ref }) => `${ref.rule} ${ref.subject}`);
    const more = expired.length - names.length;
    const list = more > 0 ? `${names.join(', ')} and ${more} more` : names.join(', ');
    await tell(`${expired.length} event(s) expired after 24 h without a session: ${list}. Details: omc event-rules runs`);
    writeEventRows(expired.map(({ ref }) => ({ type: 'expired' as const, at: iso(now), ...ref })));
  }

  /**
   * Writes a waiting row for each queued event that is free and has none, except `skip`, the event whose run is starting: its copying row
   * records it. Without the row, a queued event is lost when the watcher ends before it starts.
   */
  function recordWaiting(state: RuleState, skip?: Queued): void {
    const waiting: Array<Extract<RuleRow, { type: 'waiting' }>> = [];
    for (const item of queue) {
      if (item === skip) continue;
      const ref = eventRefOf(item);
      if (eventState(state, ref) !== 'free' || state.waiting.has(eventId(ref))) continue;
      waiting.push({ type: 'waiting', at: iso(clock()), eventAt: item.event.at, ...ref });
    }
    if (waiting.length > 0) writeRows(waiting);
  }

  /**
   * Expires the old events, then starts the queued events from the oldest while the journal admits them. The events that stay queued have
   * their waiting rows before each start and at the end, also when the runner is closing. Nothing starts while a row waits to be written.
   */
  async function drain(active: Map<string, Watch>): Promise<void> {
    queue.sort((a, b) => Date.parse(a.event.at) - Date.parse(b.event.at) || a.event.key.localeCompare(b.event.key));
    let state = readState();
    if (state === null) return;
    // A closing runner starts nothing and expires nothing; the events it leaves queued are recorded, and expire later.
    if (!closed) await expire(state, active);
    for (const item of [...queue]) {
      if (closed) break;
      // A rule disabled or removed during an earlier copy takes its queued events with it: none of them is copied.
      if (!ruleStillOn(item.active)) {
        removeItem(item);
        continue;
      }
      const ref = eventRefOf(item);
      const verdict = eventState(state, ref);
      if (verdict === 'closed') {
        removeItem(item);
        continue;
      }
      if (verdict === 'open') continue;
      const { maxRunsPerDay } = item.active.rule;
      const decision = admission(state, ref, maxRunsPerDay, clock());
      if (decision === 'full') break;
      if (decision !== 'start') continue;
      if (!flushWaiting()) return;
      const run = randomUUID();
      let reserved: Admission;
      try {
        reserved = journal.reserve({ type: 'copying', at: iso(clock()), run, watcher: selfId(), ...ref }, maxRunsPerDay);
      } catch (error) {
        pause('written', messageOf(error));
        return;
      }
      // Only a written copying row ends a write fault; a declined admission writes nothing.
      if (reserved === 'start') resume('written');
      if (reserved === 'full') break;
      if (reserved !== 'start') continue;
      recordWaiting(state, item);
      await startRun(item, run);
      // A rule disabled during this copy leaves its event out of the queue, as runTick does for a rule that changed.
      if (!ruleStillOn(item.active)) removeItem(item);
      const next = readState();
      if (next === null) return;
      state = next;
    }
    recordWaiting(state);
  }

  async function runTick(): Promise<void> {
    pruneGroups();
    flushWaiting();
    const state = readState();
    if (state !== null) await settleOpenRuns(state, clock());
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
    if (!closed) await retryUndelivered(active);
    const byRepo = new Map<string, Watch[]>();
    for (const entry of active.values()) {
      const list = byRepo.get(entry.rule.repo) ?? [];
      list.push(entry);
      byRepo.set(entry.rule.repo, list);
    }
    status.keepOnly(new Set(byRepo.keys()));
    for (const [repo, list] of byRepo) {
      if (closed) break;
      await readRepo(repo, list);
    }
    if (!closed) await noticeWaiting(active);
    await drain(active);
  }

  async function runTickOnce(): Promise<void> {
    try {
      await runTick();
    } catch (error) {
      log(`[event-rules] tick failed: ${messageOf(error)}`);
    }
  }

  function tick(): Promise<void> {
    if (closed) return Promise.resolve();
    if (!inTick) {
      inTick = runTickOnce().finally(() => {
        inTick = undefined;
      });
    }
    return inTick;
  }

  /**
   * Signals the group of a process. A session of this watcher whose leader has not ended is signaled without reading its identity;
   * any other group only while its identity still matches.
   */
  function signalRun(member: ProcessId, signal: NodeJS.Signals): void {
    const live = [...running.values()].some((session) => session.pid === member.pid && !session.leader.exited);
    if (!live && processState(member, true) !== 'live') return;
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
    await Promise.all([...ending]);
    journal.flush();
  }

  return { tick, close };
}
