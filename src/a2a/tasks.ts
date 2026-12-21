/**
 * Task contract of the A2A server. One task per messageId: a repeated message returns the task it made, without a second
 * run. A contextId belongs to the peer that created it, and another peer that sends it is refused. Local states map to the
 * A2A task states through toA2ATaskState, which refuses a state it does not know.
 *
 * The store is one JSON file (tasks.json, mode 0600) in the A2A state dir.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '../lib/atomic-write.js';

export type LocalTaskState = 'queued' | 'running' | 'input-required' | 'done' | 'cancelled' | 'failed' | 'held';

export type A2aTaskState = 'submitted' | 'working' | 'input-required' | 'completed' | 'canceled' | 'failed';

/**
 * The A2A state of a local state. `held` is a message the guard kept back for the owner, so it is input-required: a
 * person decides on it. Any other value is an error, not a guess.
 */
export function toA2ATaskState(state: string): A2aTaskState {
  switch (state) {
    case 'queued':
      return 'submitted';
    case 'running':
      return 'working';
    case 'input-required':
    case 'held':
      return 'input-required';
    case 'done':
      return 'completed';
    case 'cancelled':
      return 'canceled';
    case 'failed':
      return 'failed';
    default:
      throw new Error(`unknown task state: ${state}`);
  }
}

export interface TaskRecord {
  taskId: string;
  contextId: string;
  messageId: string;
  peer: string;
  state: LocalTaskState;
  reply?: string;
  updatedAt: string;
}

export class ContextOwnershipError extends Error {}
export class MessageOwnershipError extends Error {}

export class TaskStore {
  private readonly tasks: TaskRecord[];

  constructor(private readonly file: string) {
    this.tasks = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')).tasks as TaskRecord[]) : [];
  }

  /**
   * The task of this messageId, created when it is new. A messageId used by another peer is refused, and so is a contextId
   * that another peer created.
   */
  open(input: { peer: string; messageId: string; contextId?: string }): { task: TaskRecord; created: boolean } {
    const same = this.tasks.find((task) => task.messageId === input.messageId);
    if (same) {
      if (same.peer !== input.peer) throw new MessageOwnershipError('that messageId belongs to another peer');
      return { task: same, created: false };
    }
    if (input.contextId !== undefined) {
      const owner = this.tasks.find((task) => task.contextId === input.contextId);
      if (owner && owner.peer !== input.peer) throw new ContextOwnershipError('that contextId belongs to another peer');
    }
    const task: TaskRecord = {
      taskId: randomUUID(),
      contextId: input.contextId ?? randomUUID(),
      messageId: input.messageId,
      peer: input.peer,
      state: 'queued',
      updatedAt: new Date().toISOString(),
    };
    this.tasks.push(task);
    this.save();
    return { task, created: true };
  }

  get(taskId: string): TaskRecord | undefined {
    return this.tasks.find((task) => task.taskId === taskId);
  }

  update(taskId: string, patch: { state: LocalTaskState; reply?: string }): TaskRecord {
    const task = this.get(taskId);
    if (!task) throw new Error(`no task ${taskId}`);
    task.state = patch.state;
    task.reply = patch.reply;
    task.updatedAt = new Date().toISOString();
    this.save();
    return task;
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(this.file, `${JSON.stringify({ tasks: this.tasks }, null, 2)}\n`);
  }
}
