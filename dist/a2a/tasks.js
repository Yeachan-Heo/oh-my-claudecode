/**
 * Task contract of the A2A server. One task per messageId: a repeated message returns the task it made, without a second run. A
 * contextId belongs to the peer that created it, and another peer that sends it is refused. Local states map to the A2A task
 * states through toA2ATaskState, which refuses a state it does not know.
 *
 * `held` keeps the message text in the task until the owner approves it (the run starts) or rejects it (the task is cancelled).
 * `note` says why a task failed. The store is one JSON file (tasks.json, mode 0600) in the A2A state dir. Every call reads the file
 * again, so the server and the owner's `omc a2a tasks` see each other's changes.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../lib/atomic-write.js';
/**
 * The A2A state of a local state. `held` is a message the guard kept back for the owner, so it is input-required: a person
 * decides on it. Any other value is an error, not a guess.
 */
export function toA2ATaskState(state) {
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
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Whether a taskId or a contextId is a UUID: the form this server makes, and the only form it takes from a peer. */
export function isUuid(value) {
    return typeof value === 'string' && UUID.test(value);
}
export function tasksFileOf(stateDir) {
    return join(stateDir, 'tasks.json');
}
export class ContextOwnershipError extends Error {
}
export class MessageOwnershipError extends Error {
}
export class TaskStore {
    file;
    constructor(file) {
        this.file = file;
    }
    load() {
        return existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')).tasks : [];
    }
    save(tasks) {
        mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
        atomicWriteFileSync(this.file, `${JSON.stringify({ tasks }, null, 2)}\n`);
    }
    list() {
        return this.load();
    }
    /**
     * The task of this messageId, created when it is new. A messageId used by another peer is refused, and so is a contextId
     * that another peer created. A task of a known contextId runs in the directory of that context's first task, where its claude session
     * lives, so the directory the server had now is not used for it.
     */
    open(input) {
        const tasks = this.load();
        const same = tasks.find((task) => task.messageId === input.messageId);
        if (same) {
            if (same.peer !== input.peer)
                throw new MessageOwnershipError('that messageId belongs to another peer');
            return { task: same, created: false };
        }
        let cwd = input.cwd;
        if (input.contextId !== undefined) {
            const owner = tasks.find((task) => task.contextId === input.contextId);
            if (owner && owner.peer !== input.peer)
                throw new ContextOwnershipError('that contextId belongs to another peer');
            // A legacy owner has no recorded directory: the new task then has none either, and approve refuses it.
            if (owner)
                cwd = owner.cwd;
        }
        const task = {
            taskId: randomUUID(),
            contextId: input.contextId ?? randomUUID(),
            messageId: input.messageId,
            peer: input.peer,
            cwd,
            state: 'queued',
            updatedAt: new Date().toISOString(),
        };
        tasks.push(task);
        this.save(tasks);
        return { task, created: true };
    }
    get(taskId) {
        return this.load().find((task) => task.taskId === taskId);
    }
    /**
     * Whether a claude run already started for this context, by any task of it, including a task that was cancelled or failed:
     * its claude session exists, so the next run resumes it.
     */
    sessionStartedFor(contextId) {
        return this.load().some((task) => task.contextId === contextId && task.sessionStarted === true);
    }
    /** Marks the tasks that a stopped server left queued or running as failed: their run ended with the process. */
    failInterrupted() {
        const tasks = this.load();
        let changed = false;
        for (const task of tasks) {
            if (task.state !== 'queued' && task.state !== 'running')
                continue;
            task.state = 'failed';
            task.note = 'the server stopped before this task finished';
            task.updatedAt = new Date().toISOString();
            changed = true;
        }
        if (changed)
            this.save(tasks);
    }
    update(taskId, patch) {
        const tasks = this.load();
        const task = tasks.find((entry) => entry.taskId === taskId);
        if (!task)
            throw new Error(`no task ${taskId}`);
        Object.assign(task, patch, { updatedAt: new Date().toISOString() });
        this.save(tasks);
        return task;
    }
}
