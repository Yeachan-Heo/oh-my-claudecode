/**
 * The engine of event rules. Each tick reads the repositories of the enabled rules, queues the events that match them, and
 * starts one `claude -p` session per queued event: at most MAX_SESSIONS at a time and maxRunsPerDay per rule. tick() never
 * waits for a session to end; close() stops the sessions still running. Only rules that start a new session run here.
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { cleanHostText, untrustedEnvelope } from '../../../scripts/lib/context-text-sanitize.mjs';
import { ISOLATED_ARGS } from '../../a2a/claude-run.js';
import { wakeEnv } from '../../cli/commands/cron-wake.js';
import { atomicWriteFileSync, atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { appendBoundedJsonl, readJsonlRows } from '../../lib/bounded-jsonl.js';
import { type ClaudeOnce, type ClaudeOnceResult, runClaudeOnce } from '../../lib/claude-once.js';
import { isProcessAlive, killProcessTree } from '../../platform/process-utils.js';
import { type GhRunner, runGh } from '../pr-watch/gh.js';
import { eventWatchStateDir } from '../event-watch/paths.js';
import { claimEventId, recordEventDelivered, releaseEventId } from '../event-watch/register.js';
import { createEventsState, type EventsState, readRepoEvents } from './github-events.js';
import { mismatch } from './match.js';
import { eventRulesFile, listRules } from './rules.js';
import { ruleNotice } from './notice.js';
import type { EventRule, RepoEvent, RuleEvent } from './types.js';

type NewTarget = Extract<EventRule['target'], { kind: 'new' }>;

const DAY_MS = 24 * 60 * 60_000;
/** A read after the last good one starts this long before it, so an event that was not yet visible is still caught. */
const READ_OVERLAP_MS = 10 * 60_000;
const MAX_SESSIONS = 2;
const SESSION_LIMIT_MS = 60 * 60_000;
const START_TRIES = 3;
const RUNS_KEEP = 400;
const OUTPUTS_KEEP = 50;
const STOP_GRACE_MS = 5_000;
const STOP_WAIT_MS = 2_000;
const TITLE_MAX = 200;
const GIT_TIMEOUT_MS = 120_000;
const CI_KINDS: ReadonlySet<RuleEvent> = new Set<RuleEvent>(['ci-passed', 'ci-failed']);
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';
const READ_TOOLS = ['Read', 'Grep', 'Glob', 'Bash'];
const GH_READS = ['Bash(gh pr view:*)', 'Bash(gh pr diff:*)', 'Bash(gh issue view:*)', 'Bash(gh run view:*)'];
const GIT_WRITES = ['Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git add:*)', 'Bash(git commit:*)'];

/** A row of rule-runs.jsonl. */
export type RuleRow =
  | { type: 'started'; at: string; run: string; rule: string; key: string; title: string; sessionId: string; cwd: string; worktree: string | null }
  | { type: 'done'; at: string; run: string; ok: boolean; costUsd?: number; reason: string | null }
  | { type: 'truncated'; at: string; repo: string; kind: RuleEvent }
  | { type: 'failed'; at: string; rule: string; key: string; reason: string };

/** rule-status.json: the repositories whose last read failed, with the reason and its time. */
export interface RuleStatus {
  readonly repos: Record<string, { readonly error: string; readonly at: string }>;
}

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(done: () => boolean, ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (!done() && Date.now() < until) await sleep(25);
}

/** Whether the process group of `pid` still has a member (POSIX). A group that is gone is not signalled: its pid may be reused. */
function groupAlive(pid: number): boolean {
  if (process.platform === 'win32') return isProcessAlive(pid);
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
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

/** What a finished session means: ok with its text, or a failure with the reason. */
function outcomeOf(result: ClaudeOnceResult): Outcome & { readonly raw: string } {
  const failed = (reason: string, costUsd?: number): Outcome & { readonly raw: string } => ({
    ok: false,
    text: '',
    raw: result.stdout || result.stderr,
    costUsd,
    reason,
  });
  if (result.timedOut) return failed(`timed out after ${SESSION_LIMIT_MS / 60_000} min`);
  if (result.code !== 0) return failed(result.code !== null ? `exit ${result.code}` : `signal ${result.signal}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return failed('printed no JSON');
  }
  if (typeof parsed !== 'object' || parsed === null) return failed('printed no JSON');
  const reply = parsed as { result?: unknown; is_error?: unknown; total_cost_usd?: unknown };
  const costUsd =
    typeof reply.total_cost_usd === 'number' && Number.isFinite(reply.total_cost_usd) && reply.total_cost_usd >= 0
      ? reply.total_cost_usd
      : undefined;
  if (reply.is_error === true) return failed('reported an error', costUsd);
  if (typeof reply.result !== 'string' || reply.result.trim() === '') return failed('returned no text', costUsd);
  return { ok: true, text: reply.result.trim(), raw: reply.result, costUsd, reason: null };
}

function failedOutcome(reason: string): Outcome & { readonly raw: string } {
  return { ok: false, text: '', raw: '', reason };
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
  const repoErrors = new Map<string, { error: string; at: string }>();
  const queue: Queued[] = [];
  const startTries = new Map<string, number>();
  const running = new Map<string, Session>();
  const groups = new Set<number>();
  const announced = new Set<string>();
  const dayCounts = { day: '', counts: new Map<string, number>() };
  let closed = false;
  let closing = false;
  let inTick: Promise<void> | undefined;

  function appendRow(row: RuleRow): void {
    appendBoundedJsonl(runsFile, row, { keep: RUNS_KEEP, retain: (value) => (value as { type?: unknown }).type === 'truncated' });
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

  /** Runs started today per rule name. Counted from the file when the day changes, then kept in memory. */
  function todayCounts(now: number): Map<string, number> {
    const day = localDay(now);
    if (dayCounts.day !== day) {
      dayCounts.day = day;
      dayCounts.counts = new Map();
      for (const row of readRows()) {
        if (row.type === 'started' && localDay(Date.parse(row.at)) === day) {
          dayCounts.counts.set(row.rule, (dayCounts.counts.get(row.rule) ?? 0) + 1);
        }
      }
    }
    return dayCounts.counts;
  }

  function bumpCount(ruleName: string, now: number): void {
    const counts = todayCounts(now);
    counts.set(ruleName, (counts.get(ruleName) ?? 0) + 1);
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
    await git(target.cwd, ['-c', `core.hooksPath=${NULL_DEVICE}`, 'worktree', 'add', '-b', `omc-event/${rule}-${short}`, path, sha]);
    return path;
  }

  /** Starts the session and resolves once the process has spawned. A rejection means the session did not start. */
  async function launch(item: Queued): Promise<Launched> {
    const { active, event } = item;
    const { rule, target } = active;
    const run = randomUUID();
    const short = run.slice(0, 8);
    const sessionId = randomUUID();
    const worktree = target.access === 'edit' ? await createWorktree(target, event, rule.name, short) : null;
    const cwd = worktree ?? target.cwd;
    const spawn: { pid?: number } = {};
    let onSpawned: () => void = () => undefined;
    let onFailed: (error: unknown) => void = () => undefined;
    const spawned = new Promise<void>((resolve, reject) => {
      onSpawned = resolve;
      onFailed = reject;
    });
    const finished = runClaude({
      file: target.claude,
      args: claudeArgs(target, sessionId),
      env: sessionEnv(target.access),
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
    try {
      await spawned;
    } catch (error) {
      throw new Error(`cannot start claude (${codeOrMessage(error)})`);
    }
    return { run, short, sessionId, cwd, worktree, pid: spawn.pid, finished };
  }

  function startFailed(item: Queued, key: string, reason: string): void {
    releaseEventId(key, stateDir, clock());
    const tries = (startTries.get(key) ?? 0) + 1;
    log(`[event-rules] ${item.active.rule.name}: cannot start for ${subjectOf(item.event)}: ${reason} (try ${tries} of ${START_TRIES})`);
    if (tries < START_TRIES) {
      startTries.set(key, tries);
      return;
    }
    startTries.delete(key);
    removeItem(item);
    recordEventDelivered(key, stateDir, clock());
    const at = new Date(clock()).toISOString();
    safeAppend({ type: 'failed', at, rule: item.active.rule.name, key: item.event.key, reason });
    void notify(`Rule ${item.active.rule.name} failed for ${subjectOf(item.event)}: ${reason}. Details: omc event-rules runs`).catch(
      (error: unknown) => log(`[event-rules] notice not sent: ${messageOf(error)}`),
    );
  }

  function complete(session: Session, outcome: Outcome & { readonly raw?: string }): void {
    if (session.finished) return;
    session.finished = true;
    running.delete(session.run);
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
    });
    if (outcome.ok) {
      log(`[event-rules] ${session.rule}: run ${short} finished`);
      return;
    }
    log(`[event-rules] ${session.rule}: run ${short} failed: ${reason}`);
    if (reason === 'stopped') return;
    void notify(`Rule ${session.rule} failed for ${session.subject}: ${reason}. Details: omc event-rules runs`).catch(
      (error: unknown) => log(`[event-rules] notice not sent: ${messageOf(error)}`),
    );
  }

  async function startRun(item: Queued, key: string): Promise<void> {
    let launched: Launched;
    try {
      launched = await launch(item);
    } catch (error) {
      startFailed(item, key, messageOf(error));
      return;
    }
    const { active, event } = item;
    const { run, short, sessionId, cwd, worktree, pid, finished } = launched;
    const now = clock();
    const session: Session = { run, rule: active.rule.name, subject: subjectOf(event), pid, finished: false };
    running.set(run, session);
    if (pid !== undefined) groups.add(pid);
    recordEventDelivered(key, stateDir, now);
    startTries.delete(key);
    removeItem(item);
    bumpCount(active.rule.name, now);
    safeAppend({
      type: 'started',
      at: new Date(now).toISOString(),
      run,
      rule: active.rule.name,
      key: event.key,
      title: event.title,
      sessionId,
      cwd,
      worktree,
    });
    log(`[event-rules] ${active.rule.name}: started run ${short} for ${session.subject}`);
    void finished.then(
      (result) => complete(session, outcomeOf(result)),
      (error: unknown) => complete(session, failedOutcome(`cannot run claude (${codeOrMessage(error)})`)),
    );
  }

  async function drain(): Promise<void> {
    queue.sort((a, b) => Date.parse(a.event.at) - Date.parse(b.event.at) || a.event.key.localeCompare(b.event.key));
    for (const item of [...queue]) {
      if (closed || running.size >= MAX_SESSIONS) return;
      const now = clock();
      if (Date.parse(item.event.at) < now - DAY_MS) {
        removeItem(item);
        continue;
      }
      if ((todayCounts(now).get(item.active.rule.name) ?? 0) >= item.active.rule.maxRunsPerDay) continue;
      const key = claimKeyOf(item);
      if (claimEventId(key, stateDir, now) !== 'claimed') {
        removeItem(item);
        continue;
      }
      await startRun(item, key);
    }
  }

  async function runTick(): Promise<void> {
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

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    closing = true;
    if (inTick) await inTick;
    for (const session of running.values()) {
      if (session.pid !== undefined) await killProcessTree(session.pid, 'SIGTERM');
    }
    if (groups.size > 0) await sleep(STOP_GRACE_MS);
    for (const pid of groups) {
      if (groupAlive(pid)) await killProcessTree(pid, 'SIGKILL');
    }
    await waitUntil(() => running.size === 0, STOP_WAIT_MS);
    for (const session of [...running.values()]) complete(session, failedOutcome('stopped'));
  }

  return { tick, close };
}
