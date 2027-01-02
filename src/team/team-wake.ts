import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createSwallowedErrorLogger } from '../lib/swallowed-error.js';
import { resolvePreflightBinaryPath } from './cli-detection.js';
import { appendTeamEvent } from './events.js';
import { atomicWriteJson } from './fs-utils.js';
import { readWorkerStatus } from './monitor.js';
import { ensureRuntimeCheckpoints } from './runtime-checkpoint.js';
import { findPendingRecovery, resolveRuntimeCliPath } from './runtime-owner-client.js';
import { recoverDeadWorkerV2 } from './runtime-v2.js';
import {
  assertNoPreflightProblems,
  localFindings,
  preflightEnabled,
  type PreflightFinding,
  type PreflightInput,
  type PreflightInputWorker,
} from './start-preflight.js';
import { teamStateRoot } from './state-paths.js';
import { selectTaskRecoveryCheckpoint } from './task-recovery-checkpoint.js';
import { commitRevisioned, currentOwner, loadConfig, sameOwner, withSleep, type Planned, type Refusal } from './team-config-commit.js';
import { withTeamInstanceLifecycleLock } from './team-instance.js';
import { isProcessIdentityDead } from './team-owner-epoch.js';
import {
  attachWithLine,
  realignManifestOnMismatch,
  relocateTeam,
  relocationCause,
  type RelocationResult,
} from './team-relocate.js';
import { teamListTasks } from './team-ops.js';
import { loadWorkerLaunchAttempt, observeWorkerLaunchProvider } from './worker-launch-ack.js';
import type {
  RecoverDeadWorkerV2Result,
  RecoverDeadWorkerV2Success,
  TeamConfig,
  TeamInstanceId,
  TeamSleepState,
  TeamTask,
  WorkerInfo,
  WorkerParked,
} from './types.js';

/** Timeout of one return attempt: the longest one the recovery accepts. */
const RETURN_TIMEOUT_MS = 300_000;
/** Longest last-saved text kept in the report. */
const LAST_SAVED_MAX_LENGTH = 300;
const WAKE_REPORT_FILE = 'wake-report.json';
const logEventFailure = createSwallowedErrorLogger('team.team-wake wakeTeam appendTeamEvent failed');

export type WakeWorkerOutcome = 'resumed' | 'fresh' | 'not_returned' | 'not_attempted';
export type WakeLeaderState = 'ready' | 'waiting' | 'unknown';

export interface WakeTeamOptions {
  /** The pane a team that has to move is placed in; `socketPath` names its tmux server. Without `host` the move opens a window of its own. */
  host?: { paneId: string; socketPath?: string; leader?: WakeLeaderState; attach?: string };
}

export interface WakeReportWorker {
  name: string;
  outcome: WakeWorkerOutcome;
  reason: string | null;
  task_id: string | null;
  task_subject: string | null;
  last_saved: string | null;
  last_saved_at: string | null;
  /**
   * Launch variables, by name: the candidates of the wake until a return of this helper reports its list, then the list the runtime reports. A
   * return without a list keeps the variables the record does not keep, unchecked. Names only, never values.
   */
  missing_env: string[];
  /** Set once a return of this helper reported its list, an empty list included. Absent in reports written before, and while unchecked. */
  missing_env_checked?: true;
  /**
   * The original failure of a helper that is not back, kept beside `reason`: the error the recovery returned, then the last transient failure of
   * a recovery that still runs for it. Absent when it would only repeat `reason`.
   */
  cause?: string;
}

/** Written to `wake-report.json` in the team state root after every helper. */
export interface WakeReport {
  schema_version: 1;
  team: string;
  /** Reason of the sleep the wake ends. */
  reason: TeamSleepState['reason'];
  started_at: string;
  finished_at: string | null;
  error: string | null;
  leader: WakeLeaderState | null;
  attach: string | null;
  /** The process that began this wake. While the report is unfinished and this process lives, a reader waits for the wake. */
  owner: TeamSleepState['owner'];
  workers: WakeReportWorker[];
}

/** 0 every helper is back or the team was already awake; 2 refused, nothing written; 4 some helpers are not back, or a wake is in progress. */
export interface WakeTeamResult {
  code: 0 | 2 | 4;
  reason: string | null;
  message: string;
  report: WakeReport | null;
}

type Claim =
  | { kind: 'claimed'; previous: TeamSleepState | undefined; owner: TeamSleepState['owner'] }
  | { kind: 'awake' }
  | { kind: 'in_progress' };

/** A move this wake made before it claimed the team. */
type Relocated = Extract<RelocationResult, { ok: true }>;

interface WakeRun {
  teamName: string;
  cwd: string;
  instanceId: TeamInstanceId;
  owner: TeamSleepState['owner'];
  report: WakeReport;
}

/** Path of the wake report of a team; the file is absent until a wake has started. */
export function wakeReportPath(cwd: string, teamName: string): string {
  return join(teamStateRoot(cwd, teamName), WAKE_REPORT_FILE);
}

/** The wake report of a team, or null when there is none or it does not read as one. */
export function readWakeReport(cwd: string, teamName: string): WakeReport | null {
  const path = wakeReportPath(cwd, teamName);
  if (!existsSync(path)) return null;
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<WakeReport> | null;
    if (value?.schema_version !== 1 || value.team !== teamName || !Array.isArray(value.workers)) return null;
    return value as WakeReport;
  } catch {
    return null;
  }
}

/**
 * Starts a fresh wake report for a team that is about to be returned by a restart. It replaces any report an earlier wake left, finished or not,
 * and lists every helper that is parked or has a pane as not attempted, so a reader never takes an old outcome for this one. The report
 * names this process as the owner of the wake it begins.
 */
export async function beginWakeReport(teamName: string, cwd: string, reason: TeamSleepState['reason']): Promise<void> {
  const current = await loadConfig(teamName, cwd);
  if (!current) throw new Error('team_not_active');
  const report: WakeReport = {
    schema_version: 1,
    team: teamName,
    reason,
    started_at: new Date().toISOString(),
    finished_at: null,
    error: null,
    leader: null,
    attach: null,
    owner: currentOwner('wake_owner_identity_unavailable'),
    workers: notAttemptedWorkers(current.config.workers.filter((worker) => !!worker.parked || !!worker.pane_id)),
  };
  atomicWriteJson(wakeReportPath(cwd, teamName), report);
}

/**
 * Ends the current wake report with an error, so a return that stopped before its wake finished does not read as still running.
 * Throws when there is no readable report to end.
 */
export function failWakeReport(teamName: string, cwd: string, error: string): void {
  const report = readWakeReport(cwd, teamName);
  if (!report) throw new Error('wake_report_missing');
  atomicWriteJson(wakeReportPath(cwd, teamName), { ...report, finished_at: new Date().toISOString(), error });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function refused(refusal: Refusal): WakeTeamResult {
  return { code: 2, reason: refusal.reason, message: refusal.message, report: null };
}

/** Whether the owner of the runtime that holds the recovery of this team is known to be gone. */
function ownerDead(config: TeamConfig): boolean {
  return config.runtime_owner_epoch !== undefined && isProcessIdentityDead(config.runtime_owner_epoch);
}

/**
 * Runs the start check over the parked helpers before any write. Each helper gets its own input and its launch variables fill the
 * gaps in this process's environment; the findings of all helpers are merged by code and message. Undefined when nothing blocks.
 */
function preflightRefusal(config: TeamConfig, cwd: string, parked: WorkerInfo[]): Refusal | null {
  const leaderCwd = config.leader_cwd ?? cwd;
  const worktrees = config.workspace_mode === 'worktree';
  const workers: PreflightInputWorker[] = [];
  const missingBinaries: PreflightInput['missingBinaries'] = [];
  const findings = new Map<string, PreflightFinding>();
  for (const worker of parked) {
    // A remote worker's agent runs on its host, so this machine's start check does not apply to it.
    if (worker.remote) continue;
    const agentType = worker.worker_cli;
    if (agentType === undefined) {
      return { reason: 'worker_cli_unknown', message: `Worker ${worker.name} of team "${config.name}" has no recorded CLI, so its launch cannot be checked.` };
    }
    const helper: PreflightInputWorker = {
      name: worker.name,
      agentType,
      ...(worker.permission_role ? { permissionRole: worker.permission_role } : {}),
      ...(worker.cli_home ? { cliHome: worker.cli_home } : {}),
    };
    const helperMissing: PreflightInput['missingBinaries'] = [];
    try {
      resolvePreflightBinaryPath(agentType);
    } catch (error) {
      helperMissing.push({ agentType, reason: errorText(error) });
    }
    workers.push(helper);
    missingBinaries.push(...helperMissing);
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const [name, value] of Object.entries(worker.launch_env ?? {})) {
      if (env[name] === undefined) env[name] = value;
    }
    const input: PreflightInput = { teamName: config.name, cwd: leaderCwd, worktrees, workers: [helper], missingBinaries: helperMissing };
    for (const finding of localFindings(input, { env })) findings.set(`${finding.code}\n${finding.message}`, finding);
  }
  const merged = [...findings.values()];
  if (!merged.some((finding) => finding.level === 'problem')) return null;
  const input: PreflightInput = { teamName: config.name, cwd: leaderCwd, worktrees, workers, missingBinaries };
  try {
    assertNoPreflightProblems(input, merged, process.env);
  } catch (error) {
    return { reason: 'preflight_failed', message: errorText(error) };
  }
  return { reason: 'preflight_failed', message: `Team "${config.name}" failed its start check.` };
}

/** Parked helpers in return order: the one holding the active recovery first, then the interrupted ones, then by index. */
function returnOrder(config: TeamConfig): string[] {
  const busy = config.active_recovery?.worker_name;
  return config.workers
    .filter((worker) => worker.parked)
    .sort((a, b) =>
      Number(b.name === busy) - Number(a.name === busy)
      || Number(b.parked?.interrupted === true) - Number(a.parked?.interrupted === true)
      || a.index - b.index)
    .map((worker) => worker.name);
}

function isBack(result: RecoverDeadWorkerV2Result): result is RecoverDeadWorkerV2Success {
  return result.committed && (result.outcome === 'recovered' || result.outcome === 'already_running');
}

/** A failed start that is retried once without the conversation: only a resumed conversation that did not start, on a provider still up. */
function isSecondAttemptDue(result: RecoverDeadWorkerV2Result, config: TeamConfig): boolean {
  return !result.committed
    && result.error === 'worker_startup_not_ready'
    && result.conversation === 'resumed'
    && !(result.message ?? '').startsWith('worker_startup_not_ready:provider_exited:')
    && config.active_recovery === undefined;
}

async function currentConfig(run: WakeRun): Promise<TeamConfig> {
  const current = await loadConfig(run.teamName, run.cwd);
  if (!current) throw new Error('team_not_active');
  return current.config;
}

function writeReport(run: WakeRun): void {
  atomicWriteJson(wakeReportPath(run.cwd, run.teamName), run.report);
}

/**
 * The report rows of the given helpers, all not attempted. Each row lists the launch variables this process does not have set, so a
 * variable set here, even to a value the record does not keep, is not listed.
 */
function notAttemptedWorkers(workers: WorkerInfo[]): WakeReportWorker[] {
  return workers.map((worker): WakeReportWorker => ({
    name: worker.name,
    outcome: 'not_attempted',
    reason: null,
    task_id: null,
    task_subject: null,
    last_saved: null,
    last_saved_at: null,
    missing_env: (worker.launch_env_missing_names ?? []).filter((name) => !process.env[name]),
  }));
}

const SAVED_TEXT_KEYS = ['summary', 'note'] as const;

function isRuntimeEnvelope(value: unknown): value is { previous_payload: unknown } {
  return typeof value === 'object' && value !== null && (value as { source?: unknown }).source === 'omc-runtime';
}

/** The payload a helper saved: a runtime envelope is opened to its previous payload, as often as it is nested. */
function helperPayload(payload: unknown): unknown {
  let value = payload;
  while (isRuntimeEnvelope(value)) value = value.previous_payload;
  return value;
}

/** The text of a helper's payload: a string as it is, an object by its summary or note, any other value as JSON; null when there is none. */
function savedText(payload: unknown): string | null {
  if (payload === null || payload === undefined) return null;
  if (typeof payload === 'string') return payload.length > 0 ? payload : null;
  if (typeof payload === 'object' && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    const text = SAVED_TEXT_KEYS.map((key) => record[key]).find((value): value is string => typeof value === 'string' && value.length > 0);
    if (text !== undefined) return text;
  }
  const json = JSON.stringify(payload);
  return json === undefined ? null : json;
}

/**
 * The text of the latest checkpoint saved for a helper's task, with the time it was saved; null when the helper saved no text. A
 * runtime envelope does not keep the save time of the payload it carries, so the time is null for such text.
 */
async function checkpointSaved(run: WakeRun, task: TeamTask | undefined): Promise<{ text: string; at: string | null } | null> {
  if (!task || task.version === undefined) return null;
  const selected = await selectTaskRecoveryCheckpoint(run.teamName, { ...task, version: task.version }, run.cwd);
  if (!selected.ok) return null;
  const { resume_payload: payload, updated_at: updatedAt } = selected.checkpoint;
  const text = savedText(helperPayload(payload));
  if (text === null) return null;
  return { text, at: isRuntimeEnvelope(payload) ? null : updatedAt };
}

async function workerDetails(run: WakeRun, name: string): Promise<Pick<WakeReportWorker, 'task_id' | 'task_subject' | 'last_saved' | 'last_saved_at'>> {
  const tasks = await teamListTasks(run.teamName, run.cwd);
  const task = tasks.find((candidate) => candidate.owner === name && candidate.status === 'in_progress');
  const status = await readWorkerStatus(run.teamName, name, run.cwd).catch(() => null);
  const saved = status?.reason
    ? { text: status.reason, at: status.updated_at || null }
    : await checkpointSaved(run, task);
  return {
    task_id: task?.id ?? null,
    task_subject: task?.subject ?? null,
    last_saved: saved ? saved.text.slice(0, LAST_SAVED_MAX_LENGTH) : null,
    last_saved_at: saved?.at ?? null,
  };
}

/**
 * Records one helper's outcome and writes the report atomically before the next helper starts. A list of missing launch variables the runtime
 * reports replaces the candidates of this process, an empty list included, and marks the row checked. Without that list the row keeps its
 * candidates, unless an earlier return checked them, and `candidates` replaces them unchecked. Only `cause` given here is kept; any other
 * record drops the cause of an earlier failure.
 */
async function settle(
  run: WakeRun,
  name: string,
  outcome: WakeWorkerOutcome,
  reason: string | null,
  missingEnv?: string[],
  candidates?: string[],
  cause?: string,
): Promise<void> {
  const index = run.report.workers.findIndex((worker) => worker.name === name);
  const next: WakeReportWorker = index < 0
    ? { name, outcome, reason, task_id: null, task_subject: null, last_saved: null, last_saved_at: null, missing_env: [] }
    : { ...run.report.workers[index]!, outcome, reason };
  delete next.cause;
  if (cause !== undefined) next.cause = cause;
  if (missingEnv !== undefined) {
    next.missing_env = [...missingEnv];
    next.missing_env_checked = true;
  } else if (candidates !== undefined && next.missing_env_checked !== true) {
    next.missing_env = [...candidates];
  }
  // The outcome is recorded before the details are read, so a helper that came back is counted even when its details cannot be read.
  if (index < 0) run.report.workers.push(next);
  else run.report.workers[index] = next;
  Object.assign(next, await workerDetails(run, name));
  writeReport(run);
}

/**
 * Records a helper that came back. A list the runtime reports checks its row. Without a list the row carries the variables the record does not
 * keep, unfiltered by this process's environment, and stays unchecked, so the report can say the helper may be without them. A configuration
 * that cannot be read leaves the row with no candidates, and the outcome is recorded all the same.
 */
async function settleReturned(
  run: WakeRun,
  name: string,
  outcome: WakeWorkerOutcome,
  reason: string | null,
  missingEnv: string[] | undefined,
): Promise<void> {
  if (missingEnv !== undefined) return settle(run, name, outcome, reason, missingEnv);
  let candidates: string[] = [];
  try {
    const record = (await currentConfig(run)).workers.find((worker) => worker.name === name);
    candidates = record?.launch_env_missing_names ?? [];
  } catch {
    // The outcome is recorded without candidates when the configuration cannot be read.
  }
  return settle(run, name, outcome, reason, undefined, candidates);
}

async function settleBack(run: WakeRun, name: string, result: RecoverDeadWorkerV2Success): Promise<void> {
  const outcome: WakeWorkerOutcome = result.conversation === 'resumed' ? 'resumed' : 'fresh';
  const reason = result.conversation === undefined ? 'conversation_unreported' : (result.conversation_reason ?? null);
  return settleReturned(run, name, outcome, reason, result.missing_env_names);
}

/**
 * Runs one recovery of a helper with the caller's conversation mode and the largest timeout. This process's environment is offered for the
 * helper's missing launch variables; only a new request records it, and joining a request that already exists does not. Checkpoints are
 * published first; a checkpoint that cannot be published is left to the recovery, which reports it.
 */
async function recover(
  run: WakeRun,
  workerName: string,
  requestId: string,
  resumeConversation: boolean | undefined,
): Promise<RecoverDeadWorkerV2Result> {
  await ensureRuntimeCheckpoints(run.teamName, workerName, run.cwd, 'worker_stopped');
  return recoverDeadWorkerV2(run.teamName, run.cwd, {
    workerName,
    requestId,
    instanceId: run.instanceId,
    timeoutMs: RETURN_TIMEOUT_MS,
    callerEnvironment: true,
    ...(resumeConversation === undefined ? {} : { resumeConversation }),
  });
}

async function providerProvenDead(run: WakeRun, worker: WorkerInfo): Promise<boolean> {
  const provider = worker.launch_descriptor?.provider ?? worker.worker_cli;
  if (!provider || !worker.pane_id || !worker.launch_attempt_id) return false;
  // The record keeps its attempt after the cleanup of that attempt removed the current pointer, so the attempt is read from the record.
  const attempt = await loadWorkerLaunchAttempt({
    cwd: run.cwd,
    teamName: run.teamName,
    workerName: worker.name,
    instanceId: run.instanceId,
    paneId: worker.pane_id,
    provider,
    attemptId: worker.launch_attempt_id,
    runtimeCliPath: resolveRuntimeCliPath(),
  });
  return attempt !== null && (await observeWorkerLaunchProvider(attempt)) === 'dead';
}

/** Moves the pane a failed return left on the worker into its parked record, under the lifecycle lock. */
async function movePaneToParked(run: WakeRun, name: string, pane: string): Promise<void> {
  await withTeamInstanceLifecycleLock(run.cwd, run.teamName, () =>
    commitRevisioned(run.teamName, run.cwd, (config): Planned<null> => {
      const target = config.workers.find((worker) => worker.name === name);
      if (!target?.parked || target.pane_id !== pane) return { unchanged: null };
      const parked: WorkerParked = { ...target.parked, pane_id: pane };
      const moved: WorkerInfo = { ...target, parked };
      delete moved.pane_id;
      return {
        config: { ...config, workers: config.workers.map((worker) => (worker.name === name ? moved : worker)) },
        info: null,
      };
    }));
}

/**
 * Final failure of a helper: its pane moves to the parked record only with proof that the provider is dead. The reason keeps its meaning; the
 * cause keeps the error the recovery returned, and the last transient failure of a recovery that still runs for this helper.
 */
async function settleFailure(run: WakeRun, name: string, failed: RecoverDeadWorkerV2Result): Promise<void> {
  let reason: string = failed.committed ? 'recovery_not_back' : failed.error;
  const config = await currentConfig(run);
  const worker = config.workers.find((candidate) => candidate.name === name);
  if (worker?.parked && worker.pane_id) {
    if (await providerProvenDead(run, worker)) await movePaneToParked(run, name, worker.pane_id);
    else reason = 'worker_process_not_proven_dead';
  }
  const active = config.active_recovery;
  const cause = causeOf(failed, active?.worker_name === name ? active.last_failure : undefined);
  await settle(run, name, 'not_returned', reason, failed.missing_env_names, undefined, cause === reason ? undefined : cause);
}

/** The error the recovery returned, then the last transient failure of the recovery still running; undefined when neither is known. */
function causeOf(failed: RecoverDeadWorkerV2Result, lastFailure: string | undefined): string | undefined {
  const parts = [failed.committed ? undefined : failed.error, lastFailure]
    .filter((part): part is string => part !== undefined && part !== '');
  return parts.length === 0 ? undefined : parts.join(': ');
}

/**
 * The recovery that holds the loop after a failed return: the active one, or a request of this helper that is still waiting for its owner.
 */
async function blockingRecovery(run: WakeRun, name: string): Promise<string | null> {
  const active = (await currentConfig(run)).active_recovery;
  if (active) return active.worker_name;
  return findPendingRecovery(run.cwd, run.teamName, name, run.instanceId) ? name : null;
}

/** The result of the request of this helper that is still waiting for its owner, joined now; null when there is no such request. */
async function joinPendingRecovery(run: WakeRun, name: string): Promise<RecoverDeadWorkerV2Result | null> {
  const pending = findPendingRecovery(run.cwd, run.teamName, name, run.instanceId);
  return pending ? recover(run, name, pending.requestId, pending.resumeConversation) : null;
}

/**
 * Returns the parked helpers one at a time. A recovery still in flight for a dead owner is joined first, and its result is the first
 * attempt of its helper. Every other helper starts with the request still waiting for its owner, if one exists, and otherwise with a
 * resumed attempt; that first attempt counts as the one attempt, and at most one fresh attempt follows a failed resume that did not
 * start. A busy recovery, or a request still waiting for its owner after a failed return, ends the loop; the helpers after it are not
 * attempted.
 */
async function returnWorkers(run: WakeRun, claimed: TeamConfig): Promise<void> {
  const deadRecovery = claimed.active_recovery && ownerDead(claimed) ? claimed.active_recovery.worker_name : null;
  let firstAttempt: { name: string; result: RecoverDeadWorkerV2Result } | null = null;
  if (deadRecovery !== null) {
    const joined = await joinPendingRecovery(run, deadRecovery);
    if (joined && isBack(joined)) await settleBack(run, deadRecovery, joined);
    else if (joined) firstAttempt = { name: deadRecovery, result: joined };
  }

  let blockedBy: string | null = null;
  for (const name of returnOrder(claimed)) {
    const config = await currentConfig(run);
    const helper = config.workers.find((worker) => worker.name === name);
    if (!helper?.parked) continue;
    if (helper.parked.cleanup_pending) {
      await settle(run, name, 'not_returned', 'worker_cleanup_incomplete');
      continue;
    }
    if (blockedBy !== null) {
      await settle(run, name, 'not_attempted', `blocked_by:${blockedBy}`);
      continue;
    }
    const busy = config.active_recovery;
    if (busy && busy.worker_name !== name) {
      blockedBy = busy.worker_name;
      await settle(run, name, 'not_attempted', `blocked_by:${busy.worker_name}`);
      continue;
    }

    const first = firstAttempt?.name === name ? firstAttempt.result : await joinPendingRecovery(run, name);
    let result = first ?? (await recover(run, name, randomUUID(), true));
    if (isBack(result)) {
      await settleBack(run, name, result);
      continue;
    }
    let holder = await blockingRecovery(run, name);
    if (holder === null && isSecondAttemptDue(result, await currentConfig(run))) {
      const second = await recover(run, name, randomUUID(), undefined);
      if (isBack(second)) {
        await settleReturned(run, name, 'fresh', 'conversation_resume_failed', second.missing_env_names);
        continue;
      }
      result = second;
      holder = await blockingRecovery(run, name);
    }
    await settleFailure(run, name, result);
    blockedBy = holder;
  }
}

/** Removes the sleep once the wake has run, when the sleep is still the one this wake owns. */
async function finishWake(run: WakeRun): Promise<void> {
  await withTeamInstanceLifecycleLock(run.cwd, run.teamName, () =>
    commitRevisioned(run.teamName, run.cwd, (config): Planned<null> => {
      if (!config.sleep || !sameOwner(config.sleep.owner, run.owner)) return { unchanged: null };
      return { config: withSleep(config, undefined), info: null };
    }));
}

/**
 * Puts back the sleep a wake that failed before it finished had, when the wake still owns it. A helper parked at the takeover that came
 * back already runs again, so the team is then left partial rather than asleep; a team that had no sleep gets none back. Returns whether
 * such a helper is back. A sleep this wake did not write is left alone, because its owner is not `owner`.
 */
async function restoreSleep(
  teamName: string,
  cwd: string,
  owner: TeamSleepState['owner'],
  workers: WakeReportWorker[],
  previous: TeamSleepState | undefined,
): Promise<boolean> {
  let back = false;
  await withTeamInstanceLifecycleLock(cwd, teamName, () =>
    commitRevisioned(teamName, cwd, (config): Planned<null> => {
      back = workers.some((worker) => {
        if (worker.outcome === 'resumed' || worker.outcome === 'fresh') return true;
        const now = config.workers.find((candidate) => candidate.name === worker.name);
        return now !== undefined && !now.parked && !!now.pane_id;
      });
      if (!config.sleep || !sameOwner(config.sleep.owner, owner)) return { unchanged: null };
      if (!back || previous === undefined) return { config: withSleep(config, previous), info: null };
      return { config: withSleep(config, { ...config.sleep, phase: 'partial', updated_at: new Date().toISOString() }), info: null };
    }));
  return back;
}

/**
 * The attach text of this wake, with the `Attach with` line of the previous wake report added while that report names the tmux window the team
 * still has. A wake that moves nothing has no window line of its own, so it keeps the one of the window it returns helpers into.
 */
function withCarriedAttach(attach: string | null, previous: WakeReport | null, config: TeamConfig): string | null {
  const line = attachWithLine(config);
  if (line === null || !previous?.attach?.split('\n').includes(line)) return attach;
  if (attach?.split('\n').includes(line)) return attach;
  return attach === null ? line : `${line}\n${attach}`;
}

function workersBack(report: WakeReport): number {
  return report.workers.filter((worker) => worker.outcome === 'resumed' || worker.outcome === 'fresh').length;
}

function resultOf(report: WakeReport): WakeTeamResult {
  const back = workersBack(report);
  const lines = [
    `Team "${report.team}": ${back} of ${report.workers.length} workers are back.`,
    ...report.workers.map((worker) => `${worker.name}  ${worker.outcome}${worker.reason ? `  ${worker.reason}` : ''}`),
  ];
  const code = back === report.workers.length ? 0 : 4;
  return { code, reason: code === 0 ? null : 'workers_not_back', message: lines.join('\n'), report };
}

/**
 * Wakes a sleeping team: returns each parked helper to its conversation, one at a time, and writes the outcome of every helper to
 * `wake-report.json`. A team that a restart or a lost tmux server left without its window is moved first (`relocateTeam`). A second wake
 * while a live owner runs does no work and reports that the wake is in progress. A dead owner's phase is taken over. The sleep is removed
 * at the end, and a helper that is not back stays parked for the next wake. A failed wake puts back the sleep it found.
 */
export async function wakeTeam(teamName: string, cwd: string, options: WakeTeamOptions = {}): Promise<WakeTeamResult> {
  const startedAt = new Date().toISOString();
  let run: WakeRun | null = null;
  // The sleep this wake wrote, and the sleep a failed wake puts back. `sleepOwner` is set once a write of this wake may hold the sleep.
  let sleepOwner: TeamSleepState['owner'] | undefined;
  let previous: TeamSleepState | undefined;
  let relocation: Relocated | null = null;
  try {
    // An interrupted host rebind leaves the manifest on the new server while the config names the old one; the read below refuses that pair.
    await realignManifestOnMismatch(teamName, cwd);
    const snapshot = await loadConfig(teamName, cwd);
    if (!snapshot) return refused({ reason: 'team_not_active', message: `Team "${teamName}" is not active.` });
    const config = snapshot.config;
    if (config.instance_id === undefined) {
      return refused({ reason: 'team_instance_authority_missing', message: `Team "${teamName}" has no instance id, so it cannot be woken.` });
    }

    const callerSession = process.env.CLAUDE_CODE_SESSION_ID?.trim();
    if (callerSession && callerSession !== config.leader_session_id) {
      return refused({ reason: 'not_leader', message: `Run omc team takeover ${teamName} first.` });
    }

    const cause = await relocationCause(config);
    if (cause !== null && typeof cause !== 'string') return refused(cause);
    // A move checks the start of every helper before it writes; a wake without a move checks its parked helpers.
    const checked = cause === null ? config.workers.filter((worker) => worker.parked) : config.workers;
    if (checked.length > 0 && preflightEnabled(process.env)) {
      const problem = preflightRefusal(config, cwd, checked);
      if (problem) return refused(problem);
    }

    const instanceId = config.instance_id;
    if (cause !== null) {
      const now = new Date().toISOString();
      sleepOwner = currentOwner('wake_owner_identity_unavailable');
      // The sleep a move puts back when it fails, as a move of a team that had no sleep leaves it asleep.
      const sleepBefore: TeamSleepState = config.sleep ?? { phase: 'asleep', reason: 'restart', owner: sleepOwner, requested_at: now, updated_at: now };
      const moved = await relocateTeam({
        teamName,
        cwd,
        instanceId,
        cause,
        host: options.host && { paneId: options.host.paneId, socketPath: options.host.socketPath },
      });
      if (!moved.ok) {
        if (moved.reason === 'wake_in_progress') {
          return { code: 4, reason: 'wake_in_progress', message: moved.message, report: readWakeReport(cwd, teamName) };
        }
        // A refused move writes nothing; a sleep it wrote before it failed is put back.
        await restoreSleep(teamName, cwd, sleepOwner, [], sleepBefore).catch(() => false);
        return refused({ reason: moved.reason, message: moved.message });
      }
      relocation = moved;
      previous = moved.previous;
    }

    // The sleep this wake's own move wrote is its own; any other live waking sleep belongs to a wake that is running.
    const relocated = relocation !== null;
    const claimed = await withTeamInstanceLifecycleLock(cwd, teamName, () =>
      commitRevisioned(teamName, cwd, (current): Planned<Claim> => {
        if (current.instance_id !== instanceId) {
          return { refused: { reason: 'instance_mismatch', message: `Team "${teamName}" was replaced while it was checked.` } };
        }
        if ((current.lifecycle_state ?? 'active') !== 'active') {
          return { refused: { reason: 'team_not_active', message: `Team "${teamName}" is not active.` } };
        }
        const sleep = current.sleep;
        const live = sleep !== undefined && !isProcessIdentityDead(sleep.owner);
        const ours = relocated && sleep !== undefined && sameOwner(sleep.owner, currentOwner('wake_owner_identity_unavailable'));
        if (sleep?.phase === 'waking' && live && !ours) return { unchanged: { kind: 'in_progress' } };
        if (sleep?.phase === 'stopping' && live) {
          return { refused: { reason: 'sleep_in_progress', message: `Team "${teamName}" is going to sleep; wake it when that ends.` } };
        }
        if (!current.workers.some((worker) => worker.parked)) {
          if (!sleep) return { unchanged: { kind: 'awake' } };
          if (ours || sleep.phase === 'partial' || !live) return { config: withSleep(current, undefined), info: { kind: 'awake' } };
          return { refused: { reason: 'sleep_in_progress', message: `Team "${teamName}" is going to sleep; wake it when that ends.` } };
        }
        const now = new Date().toISOString();
        const owner = currentOwner('wake_owner_identity_unavailable');
        const waking: TeamSleepState = {
          phase: 'waking',
          reason: sleep?.reason ?? 'user',
          owner,
          requested_at: sleep?.requested_at ?? now,
          updated_at: now,
        };
        return { config: { ...current, sleep: waking }, info: { kind: 'claimed', previous: sleep, owner } };
      }));

    if ('refused' in claimed) {
      if (sleepOwner !== undefined) await restoreSleep(teamName, cwd, sleepOwner, [], previous).catch(() => false);
      return refused(claimed.refused);
    }
    const claim = 'info' in claimed ? claimed.info : claimed.unchanged;
    if (claim.kind === 'in_progress') {
      if (sleepOwner !== undefined) await restoreSleep(teamName, cwd, sleepOwner, [], previous).catch(() => false);
      return { code: 4, reason: 'wake_in_progress', message: `Team "${teamName}" is still waking.`, report: readWakeReport(cwd, teamName) };
    }
    if (claim.kind === 'awake') return { code: 0, reason: null, message: `Team "${teamName}" is already awake.`, report: null };
    if (!('config' in claimed)) throw new Error('wake_claim_missing_config');

    if (relocation === null) {
      sleepOwner = claim.owner;
      previous = claim.previous;
    }
    const priorReport = readWakeReport(cwd, teamName);
    run = {
      teamName,
      cwd,
      instanceId,
      owner: claim.owner,
      report: {
        schema_version: 1,
        team: teamName,
        reason: claim.previous?.reason ?? 'user',
        started_at: startedAt,
        finished_at: null,
        error: null,
        leader: options.host?.leader ?? null,
        attach: withCarriedAttach(options.host?.attach ?? relocation?.attach ?? null, priorReport, claimed.config),
        owner: claim.owner,
        workers: notAttemptedWorkers(claimed.config.workers.filter((worker) => worker.parked)),
      },
    };
    writeReport(run);
    await returnWorkers(run, claimed.config);
    await finishWake(run);
    run.report.finished_at = new Date().toISOString();
    writeReport(run);
    // The event is recorded after the sleep is removed and never changes the result: a failed write is only logged.
    await appendTeamEvent(teamName, {
      type: 'team_wake',
      worker: 'leader-fixed',
      reason: `${workersBack(run.report)}/${run.report.workers.length}`,
    }, cwd).catch(logEventFailure);
    return resultOf(run.report);
  } catch (error) {
    const message = errorText(error);
    if (run) {
      run.report.error = message;
      run.report.finished_at = new Date().toISOString();
      try {
        writeReport(run);
      } catch {
        // The failure is reported below; the report keeps the state it was last written in.
      }
    }
    // A failed restore leaves the waking phase for the next wake to take over. A helper that came back leaves the team partial, so the outcome is 4.
    const back = sleepOwner !== undefined
      ? await restoreSleep(teamName, cwd, sleepOwner, run?.report.workers ?? [], previous).catch(() => false)
      : false;
    return { code: back ? 4 : 2, reason: 'wake_failed', message: `Team "${teamName}" could not be woken: ${message}`, report: run?.report ?? null };
  }
}
