import type { WorkerLaunchDescriptor } from './types.js';
export declare function recordContainerLaunch(cwd: string, teamName: string, workerName: string, descriptor: WorkerLaunchDescriptor): void;
/**
 * Throws unless a persisted descriptor may be run again. A team with container launches, a container backend
 * in this process, or a descriptor that names a container runtime requires the recorded launch of this worker:
 * the file could otherwise name any host program, or `run` options that hand the host to the container.
 */
export declare function assertHostRecordedLaunch(descriptor: WorkerLaunchDescriptor, teamName: string, workerName: string, cwd: string, env?: NodeJS.ProcessEnv): void;
/** Drops the launch records of a team that was shut down, so a later host team of the same name is not bound by them. */
export declare function forgetContainerLaunches(cwd: string, teamName: string): void;
