/**
 * Record of a closed team, kept per project so that `omc team list` and `show` can explain a
 * closed team after its state directory is gone. Writing happens only when OMC_TEAM_HISTORY is
 * exactly '1'; reading always works. A failed write is reported by the caller and never stops a
 * team shutdown or a scale-down.
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'fs';
import { join } from 'path';
import { redactImportedText } from '../features/session-import/redact.js';
import { atomicWriteJson } from './fs-utils.js';
import { canonicalTeamOmcRoot, teamStateRoot } from './state-paths.js';
import {
  isValidTeamInstanceId,
  type TeamConfig,
  type TeamInstanceId,
  type TeamTask,
  type WorkerInfo,
} from './types.js';

export const TEAM_CLOSED_BY = ['command', 'leader-session-ended', 'api', 'mcp', 'runtime-exit', 'unknown'] as const;
export type TeamClosedBy = typeof TEAM_CLOSED_BY[number];

export interface TeamHistoryWorker {
  name: string;
  provider: string | null;
  role: string;
  branch: string | null;
  /** Null for a worker that was still in the team when it closed. */
  retired_at: string | null;
}

export interface TeamHistoryTask {
  id: string;
  title: string;
  status: string;
  worker: string | null;
  branch: string | null;
  commit: string | null;
  completed_at: string | null;
  outcome: string | null;
}

export interface TeamHistoryRecord {
  schema_version: 1;
  instance_id: TeamInstanceId;
  team_name: string;
  cwd: string;
  created_at: string;
  closed_at: string;
  closed_by: TeamClosedBy;
  forced: boolean;
  workers: TeamHistoryWorker[];
  tasks: TeamHistoryTask[];
  tasks_omitted: number;
}

/** A worker removed by scale-down, kept until the team closes so that its branch reaches the record. */
interface RetiredWorker {
  name: string;
  provider: string | null;
  role: string;
  branch: string | null;
  retired_at: string;
}

const TASKS_KEPT = 200;
const TITLE_MAX = 200;
const OUTCOME_MAX = 500;
const RECORDS_KEPT = 50;
const SAFE_WORKER_NAME = /^[A-Za-z0-9_-]+$/;

/** Exactly '1' turns the history on; any other value, including 'true', leaves it off. */
export function teamHistoryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_TEAM_HISTORY === '1';
}

function historyDir(cwd: string): string {
  return join(canonicalTeamOmcRoot(cwd), 'state', 'team-history');
}

function retiredDir(cwd: string, teamName: string): string {
  return join(teamStateRoot(cwd, teamName), 'retired-workers');
}

function truncate(text: string, max: number): string {
  return Array.from(text).slice(0, max).join('');
}

function workerProvider(worker: WorkerInfo): string | null {
  return worker.launch_descriptor?.provider ?? worker.worker_cli ?? null;
}

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return null;
  }
}

/** Paths of the JSON files directly inside `dir`; a missing directory or a regular file gives none. */
function jsonFilesIn(dir: string): string[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => join(dir, name));
}

function isHistoryRecord(value: unknown): value is TeamHistoryRecord {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return r.schema_version === 1
    && typeof r.instance_id === 'string'
    && typeof r.team_name === 'string'
    && typeof r.closed_at === 'string'
    && Array.isArray(r.workers)
    && Array.isArray(r.tasks);
}

function readRetiredWorkers(cwd: string, teamName: string): RetiredWorker[] {
  const retired: RetiredWorker[] = [];
  for (const path of jsonFilesIn(retiredDir(cwd, teamName))) {
    const value = readJsonFile(path);
    if (typeof value !== 'object' || value === null) continue;
    const r = value as Record<string, unknown>;
    if (typeof r.name !== 'string' || typeof r.role !== 'string' || typeof r.retired_at !== 'string') continue;
    retired.push({
      name: r.name,
      provider: typeof r.provider === 'string' ? r.provider : null,
      role: r.role,
      branch: typeof r.branch === 'string' ? r.branch : null,
      retired_at: r.retired_at,
    });
  }
  return retired;
}

/**
 * Keeps a worker removed by scale-down, so that its branch can be named in the record of the team.
 * Does nothing unless OMC_TEAM_HISTORY is '1'. Throws when the file cannot be written; the caller decides.
 */
export function recordRetiredWorker(teamName: string, cwd: string, worker: WorkerInfo): void {
  if (!teamHistoryEnabled()) return;
  if (!SAFE_WORKER_NAME.test(worker.name)) throw new Error(`unsafe worker name: ${worker.name}`);
  const record: RetiredWorker = {
    name: worker.name,
    provider: workerProvider(worker),
    role: worker.role,
    branch: worker.worktree_branch ?? null,
    retired_at: new Date().toISOString(),
  };
  atomicWriteJson(join(retiredDir(cwd, teamName), `${worker.name}.json`), record);
}

/**
 * Branch of the worker that owned a task. A name that is both a retired worker and a present one
 * goes to the retired one when the task completed no later than its retirement.
 */
function branchFor(task: TeamTask, config: TeamConfig, retired: RetiredWorker[]): string | null {
  const owner = task.owner;
  if (!owner) return null;
  const retiredWorker = retired.find((r) => r.name === owner);
  const present = config.workers.find((w) => w.name === owner);
  if (retiredWorker && present) {
    const completed = task.completed_at ? Date.parse(task.completed_at) : Number.NaN;
    const retiredAt = Date.parse(retiredWorker.retired_at);
    const finishedBeforeRetirement = !Number.isNaN(completed) && completed <= retiredAt;
    return finishedBeforeRetirement ? retiredWorker.branch : (present.worktree_branch ?? null);
  }
  if (retiredWorker) return retiredWorker.branch;
  return present?.worktree_branch ?? null;
}

function toHistoryTask(task: TeamTask, config: TeamConfig, retired: RetiredWorker[]): TeamHistoryTask {
  const commit = task.metadata?.worktree_completion_commit;
  const raw = task.result ?? task.error;
  return {
    id: task.id,
    title: truncate(redactImportedText(task.subject).value, TITLE_MAX),
    status: task.status,
    worker: task.owner ?? null,
    branch: branchFor(task, config, retired),
    commit: typeof commit === 'string' ? commit : null,
    completed_at: task.completed_at ?? null,
    outcome: raw ? truncate(redactImportedText(raw).value, OUTCOME_MAX) : null,
  };
}

export interface WriteTeamHistoryInput {
  cwd: string;
  instanceId: TeamInstanceId;
  config: TeamConfig;
  /** All tasks of the team as read at close; the first 200 are kept. */
  tasks: TeamTask[];
  closedBy: TeamClosedBy;
  forced: boolean;
}

/**
 * Writes the record of a closed team, named by its instance id, and keeps the newest records of the
 * project. Returns the path written, or null when OMC_TEAM_HISTORY is not '1'. Throws on a write error.
 */
export function writeTeamHistory(input: WriteTeamHistoryInput): string | null {
  if (!teamHistoryEnabled()) return null;
  if (!isValidTeamInstanceId(input.instanceId)) {
    throw new Error(`invalid team instance id: ${String(input.instanceId)}`);
  }
  const retired = readRetiredWorkers(input.cwd, input.config.name);
  const workers: TeamHistoryWorker[] = [
    ...input.config.workers.map((w) => ({
      name: w.name,
      provider: workerProvider(w),
      role: w.role,
      branch: w.worktree_branch ?? null,
      retired_at: null,
    })),
    ...retired.map((r) => ({
      name: r.name,
      provider: r.provider,
      role: r.role,
      branch: r.branch,
      retired_at: r.retired_at,
    })),
  ];
  const record: TeamHistoryRecord = {
    schema_version: 1,
    instance_id: input.instanceId,
    team_name: input.config.name,
    cwd: input.cwd,
    created_at: input.config.created_at,
    closed_at: new Date().toISOString(),
    closed_by: input.closedBy,
    forced: input.forced,
    workers,
    tasks: input.tasks.slice(0, TASKS_KEPT).map((t) => toHistoryTask(t, input.config, retired)),
    tasks_omitted: Math.max(0, input.tasks.length - TASKS_KEPT),
  };
  const dir = historyDir(input.cwd);
  const path = join(dir, `${input.instanceId}.json`);
  atomicWriteJson(path, record);
  pruneHistory(dir);
  return path;
}

/** Keeps the newest RECORDS_KEPT records in `dir`; files that are not records are left alone. */
function pruneHistory(dir: string): void {
  const records = readRecords(dir).sort((a, b) => Date.parse(b.record.closed_at) - Date.parse(a.record.closed_at));
  for (const { path } of records.slice(RECORDS_KEPT)) rmSync(path, { force: true });
}

function readRecords(dir: string): { path: string; record: TeamHistoryRecord }[] {
  const records: { path: string; record: TeamHistoryRecord }[] = [];
  for (const path of jsonFilesIn(dir)) {
    const value = readJsonFile(path);
    if (isHistoryRecord(value)) records.push({ path, record: value });
  }
  return records;
}

/** All records of the project, newest first by closed_at. Never writes. */
export function listTeamHistory(cwd: string): TeamHistoryRecord[] {
  return readRecords(historyDir(cwd))
    .map(({ record }) => record)
    .sort((a, b) => Date.parse(b.closed_at) - Date.parse(a.closed_at));
}

/** Records of the project whose team name or instance id is `nameOrInstance`, newest first. */
export function readTeamHistory(cwd: string, nameOrInstance: string): TeamHistoryRecord[] {
  return listTeamHistory(cwd).filter((r) => r.instance_id === nameOrInstance || r.team_name === nameOrInstance);
}
