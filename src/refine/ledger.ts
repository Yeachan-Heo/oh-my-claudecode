/**
 * Run directory and call ledger for `omc refine`.
 *
 * A run lives in <runsRoot>/<run-id>/: the original copy, the frozen rubric (rubric.json, rubric.lock), run.json,
 * calls.jsonl (one row per reserved judge pair, two calls each), iterations.jsonl (one row per scored round) and
 * rubric-corrections.jsonl. Every limit is absolute: the deadline is fixed at init, and the call budget is checked
 * when a pair is reserved, before any model is called. Reading status never reserves or calls anything.
 */

import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { freezeRubric, profileRubric, RubricChangedError, type Rubric } from '../../scripts/rubric-score.mjs';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';

export const CALLS_FILE = 'calls.jsonl';
export const ITERATIONS_FILE = 'iterations.jsonl';
export const BORDA_FILE = 'borda.jsonl';
export const CORRECTIONS_FILE = 'rubric-corrections.jsonl';
export const CALLS_PER_PAIR = 2;
// Providers that run read-only through `omc ask --read-only` (the same list as scripts/run-provider-advisor.js).
export const READ_ONLY_JUDGES: readonly string[] = ['claude', 'codex', 'gemini'];

export type StopReason = 'target_met' | 'rounds' | 'stall' | 'budget' | 'time' | 'stopped' | 'borda-converged' | 'borda-ceiling';

export interface RunRecord {
  runId: string;
  dir: string;
  target: string;
  originalFile: string;
  originalSha256: string;
  profile: string;
  goal: number;
  maxRounds: number;
  maxMinutes: number;
  maxCalls: number;
  reviewOnly: boolean;
  judges: string[];
  createdAt: string;
  deadline: string;
  rubricSha256: string;
  rubricVersion: number;
  rescoreRequired: string[];
  stop?: { reason: StopReason; at: string };
}

export interface RunStatus {
  runId: string;
  dir: string;
  profile: string;
  goal: number;
  rubricSha256: string;
  rubricVersion: number;
  judges: string[];
  maxRounds: number;
  maxCalls: number;
  callsUsed: number;
  callsRemaining: number;
  rounds: number;
  deadline: string;
  minutesRemaining: number;
  rescoreRequired: string[];
  stop?: { reason: StopReason; at: string };
}

export class RefineError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'RefineError';
    this.code = code;
  }
}

export interface InitOptions {
  runsRoot: string;
  target: string;
  profile: string;
  goal?: number;
  maxRounds?: number;
  maxMinutes?: number;
  maxCalls?: number;
  reviewOnly?: boolean;
  judges?: string[];
  now?: Date;
}

function sha256Bytes(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function rowsOf<T>(dir: string, file: string): T[] {
  const path = join(dir, file);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as T);
}

export function appendRow(dir: string, file: string, row: object): void {
  appendFileSync(join(dir, file), `${JSON.stringify(row)}\n`);
}

export function readRows<T>(dir: string, file: string): T[] {
  return rowsOf<T>(dir, file);
}

export function loadRun(dir: string): RunRecord {
  return { ...(JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')) as RunRecord), dir };
}

// dir is not persisted: JSON.stringify drops the undefined value, and loadRun sets it from the path it was given.
// Written atomically: an interrupted write must not leave a torn run.json that every later command fails to parse.
function saveRun(run: RunRecord): void {
  atomicWriteJsonSync(join(run.dir, 'run.json'), { ...run, dir: undefined });
}

export function loadRunRubric(dir: string): Rubric {
  return JSON.parse(readFileSync(join(dir, 'rubric.json'), 'utf8')) as Rubric;
}

// The sha256 that freezeRubric would give for this rubric. Computed in a scratch directory so the format is
// defined in one place: the freezing script.
function rubricSha256(rubric: Rubric): string {
  const scratch = mkdtempSync(join(tmpdir(), 'refine-rubric-'));
  try {
    return freezeRubric(scratch, rubric).sha256;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Throws rubric-changed when the rubric differs from the frozen one. A correction is the only way to change it. */
export function assertRubricUnchanged(dir: string, rubric: Rubric): void {
  let sha256: string;
  try {
    ({ sha256 } = freezeRubric(dir, rubric));
  } catch (error) {
    if (error instanceof RubricChangedError) throw new RefineError('rubric-changed', 'rubric changed after the baseline');
    throw error;
  }
  // A correction that stopped between writing the new lock and saving run.json leaves the two apart: refuse until it is finished.
  if (sha256 !== loadRun(dir).rubricSha256) {
    throw new RefineError('rubric-changed', 'rubric.lock and run.json disagree: a rubric correction did not finish');
  }
}

export function initRun(options: InitOptions): RunRecord {
  const now = options.now ?? new Date();
  const goal = options.goal ?? 95;
  const maxRounds = options.maxRounds ?? 5;
  const maxMinutes = options.maxMinutes ?? 30;
  const maxCalls = options.maxCalls ?? 14;
  const judges = options.judges ?? ['claude', 'codex'];
  if (!Number.isInteger(goal) || goal < 0 || goal > 100) throw new RefineError('invalid-input', '--goal must be an integer from 0 to 100');
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 5) throw new RefineError('invalid-input', '--max-rounds must be 1 to 5');
  // The deadline is checked before any file is written: a value that is not a date (Infinity, 1e12) would throw after the run directory exists.
  const deadline = new Date(now.getTime() + maxMinutes * 60_000);
  if (!(maxMinutes > 0) || Number.isNaN(deadline.getTime())) {
    throw new RefineError('invalid-input', '--max-minutes must be a positive number of minutes that ends within the date range');
  }
  if (!Number.isInteger(maxCalls) || maxCalls < CALLS_PER_PAIR) throw new RefineError('invalid-input', '--max-calls must allow one pair');
  if (judges.length !== 2 || judges[0] === judges[1]) throw new RefineError('invalid-input', 'two different judge providers are required');
  const notReadOnly = judges.filter((judge) => !READ_ONLY_JUDGES.includes(judge));
  if (notReadOnly.length > 0) {
    throw new RefineError('invalid-input', `judges must be read-only providers (${READ_ONLY_JUDGES.join(', ')}); got ${notReadOnly.join(', ')}`);
  }
  // The profile is read before the run directory exists: an unknown profile must not leave an empty run behind.
  let profile: Rubric;
  try {
    profile = profileRubric(options.profile);
  } catch (error) {
    throw new RefineError('invalid-input', `--profile: ${(error as Error).message}`);
  }

  const target = resolve(options.target);
  const originalBytes = readFileSync(target);
  const runId = `${now.toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
  const dir = join(options.runsRoot, runId);
  mkdirSync(dir, { recursive: true });

  const originalFile = `original${extname(target)}`;
  copyFileSync(target, join(dir, originalFile));
  // The goal is part of the frozen rubric: it is the aggregate target the verdict is computed against.
  const rubric: Rubric = { ...profile, aggregateTarget: goal };
  const { sha256 } = freezeRubric(dir, rubric);

  const run: RunRecord = {
    runId,
    dir,
    target,
    originalFile,
    originalSha256: sha256Bytes(originalBytes),
    profile: options.profile,
    goal,
    maxRounds,
    maxMinutes,
    maxCalls,
    reviewOnly: options.reviewOnly ?? false,
    judges,
    createdAt: now.toISOString(),
    deadline: deadline.toISOString(),
    rubricSha256: sha256,
    rubricVersion: 1,
    rescoreRequired: [],
  };
  saveRun(run);
  return run;
}

function callsUsed(dir: string): number {
  return rowsOf<{ reserved: number }>(dir, CALLS_FILE).reduce((sum, row) => sum + row.reserved, 0);
}

export function stopRun(dir: string, reason: StopReason, now: Date = new Date()): RunRecord {
  const run = loadRun(dir);
  if (!run.stop) {
    run.stop = { reason, at: now.toISOString() };
    saveRun(run);
  }
  return run;
}

/**
 * Reserves the two calls of one judge pair. Refuses a repeated pair id, a stopped run, a run past its deadline,
 * and a pair that would exceed the call budget; the last three also stop the run. Nothing is sent to a model here.
 */
export function beginPair(dir: string, pairId: string, now: Date = new Date()): void {
  const run = loadRun(dir);
  if (run.stop) throw new RefineError(run.stop.reason, `run is stopped: ${run.stop.reason}`);
  if (now.getTime() > Date.parse(run.deadline)) {
    stopRun(dir, 'time', now);
    throw new RefineError('time', 'run passed its deadline');
  }
  if (rowsOf<{ pairId: string }>(dir, CALLS_FILE).some((row) => row.pairId === pairId)) {
    throw new RefineError('duplicate-pair', `pair ${pairId} was already reserved`);
  }
  if (callsUsed(dir) + CALLS_PER_PAIR > run.maxCalls) {
    stopRun(dir, 'budget', now);
    throw new RefineError('budget', 'call budget is used up');
  }
  appendRow(dir, CALLS_FILE, { pairId, reserved: CALLS_PER_PAIR, at: now.toISOString() });
}

/** Whether beginPair reserved this pair (judge calls are paid for only through a reservation). */
export function isPairReserved(dir: string, pairId: string): boolean {
  return rowsOf<{ pairId: string }>(dir, CALLS_FILE).some((row) => row.pairId === pairId);
}

export function runStatus(dir: string, now: Date = new Date()): RunStatus {
  const run = loadRun(dir);
  const used = callsUsed(dir);
  // A rescored best is a baseline under a corrected rubric, not a round: only candidate rows count.
  const rounds = rowsOf<{ kind?: string }>(dir, ITERATIONS_FILE).filter((row) => row.kind === 'candidate').length;
  return {
    runId: run.runId,
    dir,
    profile: run.profile,
    goal: run.goal,
    rubricSha256: run.rubricSha256,
    rubricVersion: run.rubricVersion,
    judges: run.judges,
    maxRounds: run.maxRounds,
    maxCalls: run.maxCalls,
    callsUsed: used,
    callsRemaining: run.maxCalls - used,
    rounds,
    deadline: run.deadline,
    minutesRemaining: Math.max(0, Math.round(((Date.parse(run.deadline) - now.getTime()) / 60_000) * 100) / 100),
    rescoreRequired: run.rescoreRequired,
    stop: run.stop,
  };
}

export interface CorrectionOptions {
  prevSha256: string;
  reason: string;
  rubric: Rubric;
  now?: Date;
}

/**
 * Replaces the frozen rubric with a new version. The previous version is kept as rubric-vN.json. The original, and
 * the kept best candidate if there is one, must be scored again under the new version before they count.
 */
export function correctRubric(dir: string, options: CorrectionOptions): RunRecord {
  const now = options.now ?? new Date();
  const run = loadRun(dir);
  if (options.prevSha256 !== run.rubricSha256) {
    throw new RefineError('rubric-correction-mismatch', 'previous sha256 does not match the frozen rubric');
  }
  if (options.reason.trim() === '') throw new RefineError('invalid-input', 'a correction needs a reason');
  const rubric: Rubric = { ...options.rubric, aggregateTarget: run.goal };
  const newSha = rubricSha256(rubric);
  if (newSha === run.rubricSha256) throw new RefineError('rubric-unchanged', 'the rubric is the same as the frozen one');

  const version = run.rubricVersion;
  renameSync(join(dir, 'rubric.json'), join(dir, `rubric-v${version}.json`));
  renameSync(join(dir, 'rubric.lock'), join(dir, `rubric-v${version}.lock`));
  freezeRubric(dir, rubric);

  // Only a kept candidate has a best to rescore; the kept original is the baseline, and it is rescored in any case.
  const kept = rowsOf<{ kept?: boolean; kind?: string }>(dir, ITERATIONS_FILE).some((row) => row.kept === true && row.kind !== 'original');
  run.rubricSha256 = newSha;
  run.rubricVersion = version + 1;
  run.rescoreRequired = kept ? ['original', 'best'] : ['original'];
  saveRun(run);
  appendRow(dir, CORRECTIONS_FILE, {
    version: run.rubricVersion,
    prevSha256: options.prevSha256,
    sha256: newSha,
    reason: options.reason,
    at: now.toISOString(),
  });
  return run;
}

export function clearRescore(dir: string, item: 'original' | 'best'): void {
  const run = loadRun(dir);
  run.rescoreRequired = run.rescoreRequired.filter((entry) => entry !== item);
  saveRun(run);
}
