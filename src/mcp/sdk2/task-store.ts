/**
 * File-backed task store for the SDK 2.x standalone server.
 *
 * One JSON file per task under the OMC state directory, written atomically (temp file, then rename), so a task
 * outlives a `tasks/get` poll and its last state survives a crash. A task whose server process has gone is settled as
 * failed when the next server starts, because nothing is left to finish its work.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type {
  CreateTaskParams,
  DetailedTask,
  Task,
  TaskAccess,
  TaskStore,
} from '@modelcontextprotocol/server/ext/tasks';
import { loadSecretLiterals, maskStoredSecretsIn } from '../../../scripts/lib/secret-literals.mjs';

/** The JSON-RPC code for an internal error, used when the work of a task throws or the server restarts under it. */
const INTERNAL_ERROR = -32603;
const RESTART_MESSAGE = 'Server restarted while the task was running';
/** Task ids are generated here as UUIDs; anything else is refused before a path is built from it. */
const TASK_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** The ttl of a task whose client gave none: the client is told the same value, and a finished task expires after it. */
const DEFAULT_TTL_MS = 86_400_000;

type StoredStatus = 'working' | 'completed' | 'failed' | 'cancelled';

interface StoredTask {
  taskId: string;
  status: StoredStatus;
  statusMessage?: string;
  createdAt: number;
  lastUpdatedAt: number;
  ttlMs: number | null;
  pollIntervalMs?: number;
  principal?: string;
  context?: Record<string, unknown>;
  result?: CallToolResult;
  error?: { code: number; message: string; data?: unknown };
  /** The server process that runs the task's work. */
  pid: number;
  /** The start time of that process, when the platform reports it; a pid that now starts at another time is not it. */
  pidStart?: string;
}

export interface FileTaskStoreOptions {
  /** Directory of the task files; created when missing. */
  dir: string;
}

function snapshot(record: StoredTask): Task {
  return {
    taskId: record.taskId,
    status: record.status,
    ...(record.statusMessage !== undefined && { statusMessage: record.statusMessage }),
    createdAt: new Date(record.createdAt).toISOString(),
    lastUpdatedAt: new Date(record.lastUpdatedAt).toISOString(),
    ttlMs: record.ttlMs,
    ...(record.pollIntervalMs !== undefined && { pollIntervalMs: record.pollIntervalMs }),
  } as Task;
}

function detailed(record: StoredTask): DetailedTask {
  const base = snapshot(record);
  switch (record.status) {
    case 'working':
      return { ...base, status: 'working' } as DetailedTask;
    case 'completed':
      return { ...base, status: 'completed', result: record.result ?? { content: [] } } as DetailedTask;
    case 'failed':
      return {
        ...base,
        status: 'failed',
        error: record.error ?? { code: INTERNAL_ERROR, message: 'Task failed' },
      } as DetailedTask;
    case 'cancelled':
      return { ...base, status: 'cancelled' } as DetailedTask;
  }
}

/** Whether a process with this id exists. EPERM means it exists under another user. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The start time of a process as Linux records it in /proc, or undefined where that is not available. */
function processStartTime(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The command name is in parentheses and may hold spaces, so the fields are counted after the last ')'.
    // Field 22 (starttime) is the 20th field after the state, which is field 3.
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  } catch {
    return undefined;
  }
}

/** Whether the process that runs a task's work is still the process that started it. */
function ownerAlive(record: StoredTask): boolean {
  // The store is built at start-up, before this process creates a task: a task with this pid was left by an earlier process.
  if (record.pid === process.pid || !processAlive(record.pid)) return false;
  if (record.pidStart === undefined) return true;
  const started = processStartTime(record.pid);
  return started === undefined || started === record.pidStart;
}

const WITHHELD_TEXT = '[REDACT] the task output is withheld: the stored secrets cannot be read to mask it';

/** A task file keeps the result on disk, so stored secret literals are masked before the write, or the output is withheld. */
function storable(result: CallToolResult): CallToolResult {
  const secrets = loadSecretLiterals();
  if (secrets.notice !== '' || secrets.withheld !== '') return { content: [{ type: 'text', text: WITHHELD_TEXT }], isError: true };
  return maskStoredSecretsIn(result, secrets.literals) as CallToolResult;
}

function storableText(text: string): string {
  const secrets = loadSecretLiterals();
  if (secrets.notice !== '' || secrets.withheld !== '') return WITHHELD_TEXT;
  return maskStoredSecretsIn(text, secrets.literals) as string;
}

/** A finished task past its ttl. A working task is not expired: its late result is still wanted. */
function expired(record: StoredTask, now: number): boolean {
  return record.status !== 'working' && record.ttlMs !== null && now - record.createdAt > record.ttlMs;
}

export class FileTaskStore implements TaskStore {
  readonly #dir: string;
  /** The abort controllers of the tasks whose work runs in this process, by task id. */
  readonly #running = new Map<string, AbortController>();

  constructor(options: FileTaskStoreOptions) {
    this.#dir = options.dir;
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    this.#settleInterrupted();
  }

  async create(params: CreateTaskParams): Promise<Task> {
    if (params.ttlMs !== null && (!Number.isSafeInteger(params.ttlMs) || params.ttlMs < 0)) {
      throw new RangeError(`ttlMs must be a non-negative integer or null, got ${params.ttlMs}`);
    }
    const now = Date.now();
    const pidStart = processStartTime(process.pid);
    const record: StoredTask = {
      taskId: randomUUID(),
      status: 'working',
      createdAt: now,
      lastUpdatedAt: now,
      ttlMs: params.ttlMs ?? DEFAULT_TTL_MS,
      ...(params.pollIntervalMs !== undefined && { pollIntervalMs: params.pollIntervalMs }),
      ...(params.principal !== undefined && { principal: params.principal }),
      ...(params.context !== undefined && { context: params.context }),
      pid: process.pid,
      ...(pidStart !== undefined && { pidStart }),
    };
    this.#write(record);
    return snapshot(record);
  }

  async get(taskId: string, access?: TaskAccess): Promise<DetailedTask | undefined> {
    const record = this.#read(taskId, access);
    return record === undefined ? undefined : detailed(record);
  }

  async update(taskId: string, _inputResponses: unknown, access?: TaskAccess): Promise<boolean> {
    // No tool of this server asks the client for input, so a known task has no pending request to answer.
    return this.#read(taskId, access) !== undefined;
  }

  async cancel(taskId: string, access?: TaskAccess): Promise<boolean> {
    const record = this.#read(taskId, access);
    if (record === undefined) return false;
    if (record.status !== 'working') return true;
    record.status = 'cancelled';
    record.lastUpdatedAt = Date.now();
    this.#write(record);
    // The work of this task sees its signal aborted and stops. A task whose work runs in another process has no controller here.
    this.#running.get(taskId)?.abort();
    return true;
  }

  /**
   * Runs `work` in the background and settles the task with its result, or as failed when `work` throws. The signal that
   * `work` receives is aborted when the task is cancelled.
   */
  run(taskId: string, work: (signal: AbortSignal) => Promise<CallToolResult>): void {
    const controller = new AbortController();
    this.#running.set(taskId, controller);
    work(controller.signal).then(
      (result) => this.#settle(taskId, (record) => {
        record.status = 'completed';
        record.result = storable(result);
      }),
      (error: unknown) => {
        const message = storableText(error instanceof Error ? error.message : String(error));
        this.#settle(taskId, (record) => {
          record.status = 'failed';
          record.error = { code: INTERNAL_ERROR, message };
          record.statusMessage = message;
        });
      },
    ).catch((error: unknown) => {
      console.error(`OMC MCP task not settled: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  #settle(taskId: string, change: (record: StoredTask) => void): void {
    this.#running.delete(taskId);
    const record = this.#load(taskId);
    // A task cancelled while its work ran stays cancelled; its late result is dropped.
    if (record === undefined || record.status !== 'working') return;
    change(record);
    record.lastUpdatedAt = Date.now();
    this.#write(record);
  }

  /** The record of a task file, or undefined when the file is not JSON or its taskId is not the file's own id. */
  #readOwnRecord(file: string): StoredTask | undefined {
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(join(this.#dir, file), 'utf8'));
    } catch {
      return undefined;
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const { taskId } = value as { taskId?: unknown };
    if (typeof taskId !== 'string' || !TASK_ID.test(taskId) || `${taskId}.json` !== file) return undefined;
    return value as StoredTask;
  }

  #settleInterrupted(): void {
    for (const file of readdirSync(this.#dir)) {
      if (!file.endsWith('.json')) continue;
      const record = this.#readOwnRecord(file);
      if (record === undefined) continue;
      if (expired(record, Date.now())) {
        rmSync(join(this.#dir, file), { force: true });
        continue;
      }
      if (record.status !== 'working' || ownerAlive(record)) continue;
      record.status = 'failed';
      record.error = { code: INTERNAL_ERROR, message: RESTART_MESSAGE };
      record.statusMessage = RESTART_MESSAGE;
      record.lastUpdatedAt = Date.now();
      this.#write(record);
    }
  }

  /** A task as the caller may see it: unknown, expired and foreign-principal tasks read as absent. */
  #read(taskId: string, access?: TaskAccess): StoredTask | undefined {
    const record = this.#load(taskId);
    if (record === undefined) return undefined;
    if (record.principal !== undefined && record.principal !== access?.principal) return undefined;
    return record;
  }

  #load(taskId: string): StoredTask | undefined {
    if (!TASK_ID.test(taskId)) return undefined;
    const path = join(this.#dir, `${taskId}.json`);
    if (!existsSync(path)) return undefined;
    let record: StoredTask;
    try {
      record = JSON.parse(readFileSync(path, 'utf8')) as StoredTask;
    } catch {
      return undefined;
    }
    if (expired(record, Date.now())) {
      rmSync(path, { force: true });
      return undefined;
    }
    return record;
  }

  #write(record: StoredTask): void {
    const path = join(this.#dir, `${record.taskId}.json`);
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
    renameSync(temp, path);
  }
}
