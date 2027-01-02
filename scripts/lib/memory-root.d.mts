/** Types of memory-root.mjs (the TypeScript sources import the memory location of the scripts). */

import type { MemoryEgress } from './memory-egress.mjs';

/** Options of memoryEgressOf: the environment the switches are read from, the extra directories of the call and the fetch it uses. */
export interface MemoryEgressOptions {
  env?: NodeJS.ProcessEnv;
  extraDirs?: readonly string[];
  fetchImpl?: typeof fetch;
}

/** The project root of the memory of a directory (OMC_MEMORY=1), or null when that location is refused. */
export function memoryProjectRootOf(directory: string): string | null;

/** The checkout a directory works in (checkoutIdentity of memory-location.ts); null when the location is refused, except a home directory or a filesystem root (`.`). */
export function checkoutIdentityOf(directory: string): string | null;

/** The .omc directory that holds the memory of a directory under OMC_MEMORY=1, or null when that location is refused. */
export function memoryOmcRoot(directory: string): Promise<string | null>;

/** The .omc directory that holds the observation queue of a directory (observationQueueRoot in memory-root.mjs), or null when the memory location is refused. */
export function observationQueueRoot(directory: string, omcRoot: string, env?: NodeJS.ProcessEnv): Promise<string | null>;

/** The .omc directory that holds the memory the observations of a directory are stored in under OMC_MEMORY=1 (observationMemoryRoot in memory-root.mjs), or null when that location is refused. */
export function observationMemoryRoot(directory: string, env?: NodeJS.ProcessEnv): Promise<string | null>;

/** The egress object of a memory call made from `cwd` for the memory root `root`. */
export function memoryEgressOf(cwd: string, root: string, options?: MemoryEgressOptions): MemoryEgress;
