export interface TasksOptions {
    session?: string;
    agent?: string;
    json?: boolean;
    cwd?: string;
    processEnv?: NodeJS.ProcessEnv;
    settings?: unknown;
}
export interface TasksResult {
    code: number;
    stdout: string;
}
/** With no words, prints the task lists of one session as text or JSON. With a word, runs the edit, import or export it names. */
export declare function tasksCommand(argv: string[], options?: TasksOptions): Promise<TasksResult>;
