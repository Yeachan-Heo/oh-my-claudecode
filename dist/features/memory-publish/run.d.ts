import { type DrainReport, type PublishSink } from './drain.js';
/**
 * The random id of this computer, kept in the global OMC state root: it keeps the pages of two computers apart in one vault or database.
 * It is not a secret.
 */
export declare function publishSourceIdPath(): string;
export declare function loadOrCreatePublishSourceId(path: string): string;
/** The sinks whose switch is on, built from the environment. */
export declare function buildPublishSinks(env: NodeJS.ProcessEnv, sourceId: string): PublishSink[];
/** One pass over the queue of a project with the sinks that are switched on. */
export declare function runMemoryPublishDrain(project: string, env?: NodeJS.ProcessEnv): Promise<DrainReport>;
/**
 * The body of the detached drain process: one drain per project at a time. Passes repeat while the queue holds files no pass has been
 * given; a sink that stops is left out of the passes that follow, and its entries stay queued. The role is released before the queue is
 * looked at again, so an entry written while the role was held is drained by this process, and an entry written after the release
 * starts a drain of its own.
 */
export declare function runMemoryPublishDrainProcess(project: string, env?: NodeJS.ProcessEnv): Promise<void>;
