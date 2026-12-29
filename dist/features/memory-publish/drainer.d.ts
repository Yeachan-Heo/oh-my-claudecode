/** The pid file of the drain of a project: the lock that holds the drain role. */
export declare function drainPidFile(project: string): string;
/** The log of the detached drain process of a project. */
export declare function drainLogFile(project: string): string;
/**
 * The module that exports `runMemoryPublishDrainProcess`, as seen from the file that starts the drain. From dist/ and from source it is
 * `run` next to that file. From a bundle (bridge/cli.cjs, bridge/mcp-server.cjs) it is the dist/ module beside bridge/.
 */
export declare function publishRunModulePath(from: string): string;
/**
 * Takes the drain role of a project. Returns false when a live drain holds it. The lock is a hard link to a file that already holds the pid
 * and the identity, so no reader sees a lock without its owner. A lock that is not held is reaped.
 */
export declare function claimDrain(project: string): boolean;
/** Gives the drain role back, unless the lock has passed to another process since. */
export declare function releaseDrain(project: string): void;
/** Starts a detached drain of the project unless one is alive. Start failures are logged; the caller's write has already happened. */
export declare function startPublishDrain(project: string, env?: NodeJS.ProcessEnv): void;
