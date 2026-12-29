export interface TaskEventsServerOptions {
    env: NodeJS.ProcessEnv;
    port: number;
}
export interface TaskEventsServer {
    host: string;
    port: number;
    close(): Promise<void>;
}
export declare function startTaskEventsServer(options: TaskEventsServerOptions): Promise<TaskEventsServer>;
