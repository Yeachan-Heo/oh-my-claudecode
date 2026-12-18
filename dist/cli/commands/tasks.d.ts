export interface TasksArgs {
    session?: string;
    agent?: string;
    json?: boolean;
}
export interface TasksOptions {
    cwd?: string;
    processEnv?: NodeJS.ProcessEnv;
    settings?: unknown;
}
export interface TasksResult {
    code: number;
    stdout: string;
}
/** Prints the task lists of one session (--session, or the newest session with a list) as text or JSON. */
export declare function tasksCommand(args: TasksArgs, options?: TasksOptions): Promise<TasksResult>;
