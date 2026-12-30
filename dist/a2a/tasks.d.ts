/**
 * Task contract of the A2A server. One task per messageId: a repeated message returns the task it made, without a second run. A
 * contextId belongs to the peer that created it, and another peer that sends it is refused. Local states map to the A2A task
 * states through toA2ATaskState, which refuses a state it does not know.
 *
 * `held` keeps the message text in the task until the owner approves it (the run starts) or rejects it (the task is cancelled).
 * `note` says why a task failed. The store is one JSON file (tasks.json, mode 0600) in the A2A state dir. Every call reads the file
 * again, so the server and the owner's `omc a2a tasks` see each other's changes.
 */
export type LocalTaskState = 'queued' | 'running' | 'input-required' | 'done' | 'cancelled' | 'failed' | 'held';
export type A2aTaskState = 'submitted' | 'working' | 'input-required' | 'completed' | 'canceled' | 'failed';
/**
 * The A2A state of a local state. `held` is a message the guard kept back for the owner, so it is input-required: a person
 * decides on it. Any other value is an error, not a guess.
 */
export declare function toA2ATaskState(state: string): A2aTaskState;
/** Whether a taskId or a contextId is a UUID: the form this server makes, and the only form it takes from a peer. */
export declare function isUuid(value: unknown): value is string;
export declare function tasksFileOf(stateDir: string): string;
export interface TaskRecord {
    taskId: string;
    contextId: string;
    messageId: string;
    peer: string;
    /** The working directory of the server that accepted the task. Every claude run of the task runs there, so --resume finds its session. */
    cwd: string;
    state: LocalTaskState;
    reply?: string;
    /** The text of a held message, kept until the owner decides on it. */
    message?: string;
    /** Why the task failed or was refused, when it did. */
    note?: string;
    /** True once a claude run started for this task. From then on the claude session of its context exists. */
    sessionStarted?: boolean;
    updatedAt: string;
}
/** The fields a change sets. A field left out keeps its value; a field set to undefined is removed. */
export type TaskPatch = Partial<Pick<TaskRecord, 'state' | 'reply' | 'message' | 'note' | 'sessionStarted'>>;
export declare class ContextOwnershipError extends Error {
}
export declare class MessageOwnershipError extends Error {
}
export declare class TaskStore {
    private readonly file;
    constructor(file: string);
    private load;
    private save;
    list(): TaskRecord[];
    /**
     * The task of this messageId, created when it is new. A messageId used by another peer is refused, and so is a contextId
     * that another peer created. A task of a known contextId runs in the directory of that context's first task, where its claude session
     * lives, so the directory the server had now is not used for it.
     */
    open(input: {
        peer: string;
        messageId: string;
        contextId?: string;
        cwd: string;
    }): {
        task: TaskRecord;
        created: boolean;
    };
    get(taskId: string): TaskRecord | undefined;
    /**
     * Whether a claude run already started for this context, by any task of it, including a task that was cancelled or failed:
     * its claude session exists, so the next run resumes it.
     */
    sessionStartedFor(contextId: string): boolean;
    /** Marks the tasks that a stopped server left queued or running as failed: their run ended with the process. */
    failInterrupted(): void;
    update(taskId: string, patch: TaskPatch): TaskRecord;
}
