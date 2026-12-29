/**
 * File-backed task store for the SDK 2.x standalone server.
 *
 * One JSON file per task under the OMC state directory, written atomically (temp file, then rename), so a task
 * outlives a `tasks/get` poll and its last state survives a crash. A task whose server process has gone is settled as
 * failed when the next server starts, because nothing is left to finish its work.
 */
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { CreateTaskParams, DetailedTask, Task, TaskAccess, TaskStore } from '@modelcontextprotocol/server/ext/tasks';
export interface FileTaskStoreOptions {
    /** Directory of the task files; created when missing. */
    dir: string;
}
export declare class FileTaskStore implements TaskStore {
    #private;
    constructor(options: FileTaskStoreOptions);
    create(params: CreateTaskParams): Promise<Task>;
    get(taskId: string, access?: TaskAccess): Promise<DetailedTask | undefined>;
    update(taskId: string, _inputResponses: unknown, access?: TaskAccess): Promise<boolean>;
    cancel(taskId: string, access?: TaskAccess): Promise<boolean>;
    /**
     * Runs `work` in the background and settles the task with its result, or as failed when `work` throws. The signal that
     * `work` receives is aborted when the task is cancelled.
     */
    run(taskId: string, work: (signal: AbortSignal) => Promise<CallToolResult>): void;
}
