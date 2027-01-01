/**
 * Runs the checks that `omc check` plans for the change since its base: lint, types, then tests. Every command starts
 * through runCheckCommand, the only place a check process is spawned. A pass is remembered under its pass key (see
 * pass-store.ts), so an unchanged tree is not checked twice; a failure is never remembered.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { spawnSpecFor } from '../../../scripts/lib/auto-check-config.mjs';
import { acquireFileLock, releaseFileLock, type FileLockHandle } from '../../lib/file-lock.js';
import { sha256 } from '../../lib/stable-hash.js';
import { killProcessTree } from '../../platform/process-utils.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import {
  forgetPass,
  passDirectory,
  passKey,
  readPass,
  readRunPoint,
  reuseEnabled,
  type RunPoint,
  writePass,
} from './pass-store.js';
import { judgeRelated, planChecks, type CheckKind, type ChecksPlan, type PlannedCheck } from './plan.js';
import { gitText, treeId } from './tree-id.js';

const KILL_AFTER_MS = 5_000;
/** How long one wait for a pass lock lasts before a stop signal is looked at again. */
const LOCK_POLL_MS = 200;
const TAIL_LINES = 80;
/** How long a log of an earlier run is kept; each process writes its own log, so they would pile up otherwise. */
const LOG_TTL_MS = 24 * 60 * 60 * 1000;
/** Document extensions, as plan.ts counts them: a change to these files alone checks nothing. */
const DOC_EXTENSIONS = new Set(['md', 'rst', 'adoc']);
const AGO_MINUTE_MS = 60_000;
const AGO_HOUR_MS = 60 * AGO_MINUTE_MS;
const SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const SIGNAL_EXIT: Partial<Record<NodeJS.Signals, number>> = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
const STATUS_EXIT = {
  passed: 0,
  'no-changes': 0,
  'not-covered': 0,
  unknown: 1,
  failed: 1,
  usage: 2,
} as const;
/** The processes of the checks that run now; a stop signal ends each of them. */
const running = new Set<ChildProcess>();
const isDoc = (path: string): boolean => DOC_EXTENSIONS.has(extname(path).slice(1).toLowerCase());

export type CheckStatus = 'passed' | 'reused' | 'failed' | 'unknown';
export type ResultStatus = keyof typeof STATUS_EXIT | 'interrupted';

export interface CheckOutcome {
  name: CheckKind;
  status: CheckStatus;
  /** The command that passed, failed or was reused. */
  argv: string[];
  /** The directory of the command relative to the repository root; `.` for the root. */
  dir: string;
  /** `full` when a whole suite ran or was reused; `related` when only the tests of the change ran. */
  scope: PlannedCheck['scope'];
  durationMs: number | null;
  /** For a reused pass: the time since it passed. */
  passedAgoMs: number | null;
  /** Why the check is unknown. */
  reason: string | null;
  /** The last lines of a failed command's output. */
  output: string[];
  log: string | null;
}

export interface CheckResult {
  status: ResultStatus;
  exitCode: number;
  base: string | null;
  sha: string | null;
  changed: string[];
  checks: CheckOutcome[];
  notes: string[];
  /** The messages that explain the status. */
  reasons: string[];
  /** The stop signal that ended the run, when one did. */
  signal: NodeJS.Signals | null;
}

export interface CheckOptions {
  cwd: string;
  base?: string;
  full: boolean;
  fresh: boolean;
  timeoutMs: number;
}

export interface CommandRun {
  exitCode: number | null;
  timedOut: boolean;
  /** `could not start: <program>` when the command did not start; otherwise null. */
  error: string | null;
  durationMs: number;
  log: string;
}

/**
 * The state a run starts from: the tree id, the run point of its directory, and the keys of both commands of the check at that
 * state. Either of the first two is null when it cannot be read; then no key is made and nothing is remembered.
 */
interface RunStart {
  tree: string | null;
  point: RunPoint | null;
  /** Read before the run. A failure removes these passes, and the passes of the state the run left (see keysAfter). */
  forget: string[];
}

interface RunContext {
  root: string;
  fresh: boolean;
  timeoutMs: number;
  print: (line: string) => void;
  stop: { signal: NodeJS.Signals | null };
}

/**
 * Runs the planned checks in order and prints each line through `print`. A failed check does not stop the others. A stop
 * signal ends the run after the current command has been stopped.
 */
export async function runChecks(options: CheckOptions, print: (line: string) => void): Promise<CheckResult> {
  let root: string;
  let plan: ChecksPlan;
  try {
    root = gitText(resolve(options.cwd), ['rev-parse', '--show-toplevel']).trim();
    plan = planChecks(root, { base: options.base, full: options.full });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    print(`omc check: ${reason}`);
    return { status: 'usage', exitCode: 2, base: null, sha: null, changed: [], checks: [], notes: [], reasons: [reason], signal: null };
  }

  const conclude = (status: ResultStatus, reasons: string[], checks: CheckOutcome[], signal: NodeJS.Signals | null = null): CheckResult => {
    const exitCode = status === 'interrupted' ? (SIGNAL_EXIT[signal ?? 'SIGTERM'] ?? 1) : STATUS_EXIT[status];
    const result: CheckResult = {
      status,
      exitCode,
      base: plan.base.label,
      sha: plan.base.sha,
      changed: plan.changed,
      checks,
      notes: plan.notes,
      reasons,
      signal,
    };
    printSummary(result, print);
    return result;
  };

  const base = plan.base;
  if (plan.status === 'no-changes') {
    return conclude('no-changes', [`No changes since ${base.label}: nothing was checked.`], []);
  }
  const count = plan.changed.length;
  print(`omc check: ${count} changed ${count === 1 ? 'file' : 'files'} since ${base.label} (${base.sha.slice(0, 7)})`);
  if (plan.status === 'unknown') return conclude('unknown', [], []);
  if (plan.checks.length === 0) {
    // Only a change to documents may end without a check; any other changed file that nothing checks is not checked.
    const notDocs = plan.changed.filter((path) => !isDoc(path));
    if (notDocs.length > 0) {
      return conclude('unknown', ['No lint, type or test command was found.', `Not checked: ${notDocs.join(', ')}`], []);
    }
    if (!options.full && !base.full) {
      return conclude(
        'not-covered',
        [`Nothing was checked: only documents changed (${plan.changed.join(', ')}). Use --full to run every check.`],
        [],
      );
    }
    return conclude('unknown', ['No lint, type or test command was found.'], []);
  }

  const stop: { signal: NodeJS.Signals | null } = { signal: null };
  const ctx: RunContext = { root, fresh: options.fresh, timeoutMs: options.timeoutMs, print, stop };
  const onSignal = (signal: NodeJS.Signals): void => {
    stop.signal = signal;
    for (const child of running) stopGroup(child);
  };
  for (const signal of SIGNALS) process.on(signal, onSignal);
  const outcomes: CheckOutcome[] = [];
  try {
    for (const check of plan.checks) {
      const outcome = await runPlanned(check, ctx);
      if (outcome === null) break;
      outcomes.push(outcome);
      print(checkLine(outcome));
      if (outcome.status === 'failed') {
        for (const line of outcome.output) print(line);
        if (outcome.log !== null) print(`  log: ${outcome.log}`);
      }
    }
  } finally {
    for (const signal of SIGNALS) process.off(signal, onSignal);
  }
  if (stop.signal !== null) return conclude('interrupted', [], outcomes, stop.signal);

  const reasons = outcomes.flatMap((outcome) => (outcome.reason === null ? [] : [outcome.reason]));
  if (plan.uncovered.length > 0) reasons.push(`Not checked: ${plan.uncovered.join(', ')}`);
  if (outcomes.some((outcome) => outcome.status === 'failed')) return conclude('failed', reasons, outcomes);
  if (reasons.length > 0) return conclude('unknown', reasons, outcomes);
  return conclude('passed', [], outcomes);
}

/**
 * Runs one command in `cwd` without a shell, with its output in a log file. It is the only place a check command starts.
 * The command runs in its own process group (except on Windows); when it exceeds `timeoutMs` or a stop signal arrives, the
 * group is stopped with SIGTERM and then, after a grace period, SIGKILL.
 */
export function runCheckCommand(argv: string[], cwd: string, timeoutMs: number): Promise<CommandRun> {
  const log = logPathOf(argv, cwd);
  const program = argv[0] ?? '';
  const started = Date.now();
  const startFailed = (): CommandRun => ({
    exitCode: null,
    timedOut: false,
    error: `could not start: ${program}`,
    durationMs: Date.now() - started,
    log,
  });

  const spec = spawnSpecFor(argv);
  if ('missing' in spec || 'refused' in spec) return Promise.resolve(startFailed());

  mkdirSync(dirname(log), { recursive: true });
  pruneOldLogs(dirname(log), Date.now());
  const fd = openSync(log, 'w');
  let child: ChildProcess | null = null;
  try {
    child = spawn(spec.command, spec.args, {
      cwd,
      stdio: ['ignore', fd, fd],
      detached: process.platform !== 'win32',
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
  } catch {
    child = null;
  } finally {
    closeSync(fd);
  }
  if (child === null) return Promise.resolve(startFailed());

  const proc: ChildProcess = child;
  return new Promise<CommandRun>((resolvePromise) => {
    let timedOut = false;
    let settled = false;
    running.add(proc);
    const limit = setTimeout(() => {
      timedOut = true;
      stopGroup(proc);
    }, timeoutMs);
    const settle = (exitCode: number | null, error: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      running.delete(proc);
      resolvePromise({ exitCode, timedOut, error, durationMs: Date.now() - started, log });
    };
    proc.once('error', () => settle(null, `could not start: ${program}`));
    proc.once('exit', (code) => settle(code, null));
  });
}

/** Sends SIGTERM to the process group now and SIGKILL after a grace period, for whatever still runs in it. */
function stopGroup(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  void killProcessTree(pid, 'SIGTERM');
  setTimeout(() => {
    void killProcessTree(pid, 'SIGKILL');
  }, KILL_AFTER_MS);
}

async function runPlanned(check: PlannedCheck, ctx: RunContext): Promise<CheckOutcome | null> {
  if (ctx.stop.signal !== null) return null;
  // With OMC_CHECK_REUSE=0 there is no tree id, no key and no lock: every command runs.
  if (!reuseEnabled()) return execute(check, ctx, null);
  const tree = treeId(ctx.root);
  if (!ctx.fresh) {
    const reused = findPass(check, ctx, tree);
    if (reused !== null) return reused;
  }
  // A second agent that runs the same check waits here, then takes the pass that the first one records.
  const key = keyOf(ctx, check.argv, check.cwd, tree, pointOf(ctx, check.cwd, tree));
  const handle = key === null ? null : await acquireLock(key, ctx);
  try {
    if (ctx.stop.signal !== null) return null;
    // The tree may have changed while this process waited for the lock: the pass and the run use the tree as it is now.
    const locked = treeId(ctx.root);
    if (handle !== null && !ctx.fresh) {
      const reused = findPass(check, ctx, locked);
      if (reused !== null) return reused;
    }
    return await execute(check, ctx, locked);
  } finally {
    if (handle !== null) releaseFileLock(handle);
  }
}

async function execute(check: PlannedCheck, ctx: RunContext, tree: string | null): Promise<CheckOutcome | null> {
  const point = pointOf(ctx, check.cwd, tree);
  const start: RunStart = { tree, point, forget: keysOf(ctx, check, tree, point) };
  let run = await runCheckCommand(check.argv, check.cwd, ctx.timeoutMs);
  if (ctx.stop.signal !== null) return null;
  if (run.error !== null || run.timedOut) return unknownOutcome(check, ctx, check.argv, check.scope, run);
  if (check.name === 'tests' && check.scope === 'related') {
    const verdict = judgeRelated(run.exitCode ?? 1, readLog(run.log));
    if (verdict === 'passed') return outcomeOf(check, ctx, check.argv, 'related', run, start, true);
    // A related run that did not pass decides nothing: the full command runs, as it does in ralph.
    if (verdict === 'failed') forgetRun(ctx, check, start);
    ctx.print(
      verdict === 'run-full'
        ? '  tests: no related test ran, so the full command runs'
        : '  tests: the related run failed, so the full command runs',
    );
    run = await runCheckCommand(check.fullArgv, check.cwd, ctx.timeoutMs);
    if (ctx.stop.signal !== null) return null;
    if (run.error !== null || run.timedOut) return unknownOutcome(check, ctx, check.fullArgv, 'full', run);
    // A run of the full command is never remembered: only the command that was asked for is.
    return outcomeOf(check, ctx, check.fullArgv, 'full', run, start, false);
  }
  return outcomeOf(check, ctx, check.argv, check.scope, run, start, true);
}

/**
 * The outcome of a finished run. A pass is remembered under `argv`, keyed by the state the run left, only when `remember` is set
 * and nothing the run depends on changed during it. A failure forgets the passes of both commands for the state the run started
 * from and for the state it left, each with and without the copy in its key.
 */
function outcomeOf(
  check: PlannedCheck,
  ctx: RunContext,
  argv: string[],
  scope: PlannedCheck['scope'],
  run: CommandRun,
  start: RunStart,
  remember: boolean,
): CheckOutcome {
  const passed = run.exitCode === 0;
  if (!passed) {
    forgetRun(ctx, check, start);
  } else if (remember) {
    // The key is that of the copy as the run left it. It also names the copy when the state the run started from had ignored
    // entries beyond the known caches, because the run may have removed them.
    const end = endPointIfUnchanged(ctx, check, start);
    if (end !== null) writePass(keyOf(ctx, argv, check.cwd, start.tree, end, start.point), run.durationMs);
  }
  return {
    ...baseOf(check, ctx, argv, scope),
    status: passed ? 'passed' : 'failed',
    durationMs: run.durationMs,
    passedAgoMs: null,
    reason: null,
    output: passed ? [] : tailOf(readLog(run.log)),
    log: run.log,
  };
}

/** Removes the passes of both commands for the state the run started from and for the state it left. */
function forgetRun(ctx: RunContext, check: PlannedCheck, start: RunStart): void {
  for (const key of [...start.forget, ...keysAfter(ctx, check)]) forgetPass(key);
}

/**
 * The run point at the end of the run, when the tree and the inputs outside it are still the ones the run started from; otherwise null.
 */
function endPointIfUnchanged(ctx: RunContext, check: PlannedCheck, start: RunStart): RunPoint | null {
  if (start.tree === null || start.point === null || treeId(ctx.root) !== start.tree) return null;
  const end = readRunPoint(ctx.root, check.cwd);
  return end !== null && end.state === start.point.state ? end : null;
}

function unknownOutcome(
  check: PlannedCheck,
  ctx: RunContext,
  argv: string[],
  scope: PlannedCheck['scope'],
  run: CommandRun,
): CheckOutcome {
  return {
    ...baseOf(check, ctx, argv, scope),
    status: 'unknown',
    durationMs: run.durationMs,
    passedAgoMs: null,
    reason: run.error ?? `timed out after ${ctx.timeoutMs / 1000} s: the result is unknown`,
    output: [],
    log: run.log,
  };
}

/** The reused pass of the full command, then of the related one, for this tree. Null when neither passed. */
function findPass(check: PlannedCheck, ctx: RunContext, tree: string | null): CheckOutcome | null {
  const candidates: { argv: string[]; scope: PlannedCheck['scope'] }[] = [{ argv: check.fullArgv, scope: 'full' }];
  if (check.scope === 'related') candidates.push({ argv: check.argv, scope: 'related' });
  const point = pointOf(ctx, check.cwd, tree);
  for (const candidate of candidates) {
    const record = readPass(keyOf(ctx, candidate.argv, check.cwd, tree, point));
    if (record !== null) {
      return {
        ...baseOf(check, ctx, candidate.argv, candidate.scope),
        status: 'reused',
        durationMs: null,
        passedAgoMs: Date.now() - record.passedAt,
        reason: null,
        output: [],
        log: null,
      };
    }
  }
  return null;
}

/** The lock of one pass key, or null when it is not taken within the time limit, a stop signal arrives, or it cannot be made. */
async function acquireLock(key: string, ctx: RunContext): Promise<FileLockHandle | null> {
  const dir = passDirectory();
  try {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${key}.lock`);
    const deadline = Date.now() + ctx.timeoutMs;
    for (;;) {
      const handle = await acquireFileLock(path, { timeoutMs: Math.max(0, Math.min(LOCK_POLL_MS, deadline - Date.now())) });
      if (handle !== null) return handle;
      if (ctx.stop.signal !== null || Date.now() >= deadline) return null;
    }
  } catch {
    return null;
  }
}

/**
 * The pass key of `argv` in `cwd` for the tree `tree` and the state at `point`. `startPoint` is the state a run started from, for the
 * key of a pass that the run wrote. `boundToCopy` names the copy whatever the state holds. Null when the run cannot be keyed.
 */
function keyOf(
  ctx: RunContext,
  argv: readonly string[],
  cwd: string,
  tree: string | null,
  point: RunPoint | null,
  startPoint: RunPoint | null = null,
  boundToCopy = false,
): string | null {
  return passKey({ root: ctx.root, treeId: tree, argv, cwd, point, startPoint, boundToCopy });
}

/** The run point of `cwd`, read once for the keys made now. Without a tree id no key is made, so none is read. */
function pointOf(ctx: RunContext, cwd: string, tree: string | null): RunPoint | null {
  return tree === null ? null : readRunPoint(ctx.root, cwd);
}

/**
 * The keys of both commands of `check` at the state `point`, each as the state names it and as the copy names it: a pass that a
 * run wrote under the copy stays under that key after the ignored entry that named the copy is gone.
 */
function keysOf(ctx: RunContext, check: PlannedCheck, tree: string | null, point: RunPoint | null): string[] {
  const keys = [check.argv, check.fullArgv].flatMap((argv) => [
    keyOf(ctx, argv, check.cwd, tree, point),
    keyOf(ctx, argv, check.cwd, tree, point, null, true),
  ]);
  return [...new Set(keys.filter((key): key is string => key !== null))];
}

/** The keys of both commands of `check` at the state the run left: a failed run removes these passes too. */
function keysAfter(ctx: RunContext, check: PlannedCheck): string[] {
  // Without reuse no key is made, so the state the run left is not read.
  if (!reuseEnabled()) return [];
  const tree = treeId(ctx.root);
  return keysOf(ctx, check, tree, pointOf(ctx, check.cwd, tree));
}

function baseOf(
  check: PlannedCheck,
  ctx: RunContext,
  argv: string[],
  scope: PlannedCheck['scope'],
): Pick<CheckOutcome, 'name' | 'argv' | 'dir' | 'scope'> {
  return { name: check.name, argv: [...argv], dir: dirOf(ctx.root, check.cwd), scope };
}

/**
 * The log of one run: its name is its argv and its directory, and the process id, so no other process writes to it or reads
 * its output.
 */
function logPathOf(argv: readonly string[], cwd: string): string {
  const name = argv.join(' ').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60);
  return getGlobalOmcStatePath('check', `${name}-${sha256(JSON.stringify([cwd, argv])).slice(0, 12)}-${process.pid}.log`);
}

/**
 * Removes the logs in `dir` that were last written more than a day ago. A log that cannot be removed, such as one still open
 * on Windows, is left for a later run.
 */
function pruneOldLogs(dir: string, now: number): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith('.log')) continue;
    const file = join(dir, name);
    try {
      if (now - statSync(file).mtimeMs > LOG_TTL_MS) rmSync(file, { force: true });
    } catch {
      // Removed by another process, or locked by one on Windows: it is tried again next time.
    }
  }
}

function readLog(log: string): string {
  try {
    return readFileSync(log, 'utf8');
  } catch {
    return '';
  }
}

function tailOf(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines.slice(-TAIL_LINES);
}

function dirOf(root: string, cwd: string): string {
  return relative(root, cwd).split(sep).join('/') || '.';
}

function checkLine(outcome: CheckOutcome): string {
  const time = outcome.durationMs === null ? '' : `${(outcome.durationMs / 1000).toFixed(1)} s`;
  const reused = outcome.passedAgoMs === null ? '' : ` (same files passed ${agoText(outcome.passedAgoMs)})`;
  const where = outcome.dir === '.' ? '' : ` (in ${outcome.dir})`;
  return `  ${outcome.name.padEnd(6)} ${outcome.status.padEnd(8)} ${time.padEnd(7)} ${outcome.argv.join(' ')}${reused}${where}`;
}

function agoText(ms: number): string {
  if (ms < AGO_MINUTE_MS) return 'less than a minute ago';
  if (ms < AGO_HOUR_MS) return `${Math.floor(ms / AGO_MINUTE_MS)} min ago`;
  return `${Math.floor(ms / AGO_HOUR_MS)} h ago`;
}

/** The last lines of the summary: each note sits just above the final line. */
function printSummary(result: CheckResult, print: (line: string) => void): void {
  if (result.status === 'passed') {
    for (const note of result.notes) print(`  note: ${note}`);
    // The note on related checks is left out only when every test command ran in full; otherwise it says the full suite is in CI.
    const tests = result.checks.filter((check) => check.name === 'tests');
    const testsFull = tests.length > 0 && tests.every((check) => check.scope === 'full');
    const related = !testsFull && result.checks.some((check) => check.scope === 'related');
    print(`omc check: passed.${related ? ' Only checks related to the change ran; the full suite stays in CI.' : ''}`);
    return;
  }
  for (const reason of result.reasons) print(reason);
  for (const note of result.notes) print(`  note: ${note}`);
  if (result.status === 'interrupted') print(`omc check: stopped by ${result.signal}.`);
  else if (result.status === 'failed') print('omc check: failed.');
  else if (result.status === 'unknown') print('omc check: unknown.');
}
