/**
 * When the process with this pid started, as `ps` reports it, or undefined where `ps` is missing (Windows) or the process is gone.
 * A session record saves it with the adapter pid, so the reap signals a process only while it is still that adapter: a pid that the
 * system has handed to another process has another start time.
 */
export declare function processStartedAt(pid: number): string | undefined;
