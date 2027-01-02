/**
 * The directory a write comes from. A write deep in the code (a wiki page, a project memory save) reads it here instead of taking it as a
 * parameter: the tool entry point runs inside withWriteOrigin, and every await and every task that handler starts keeps that directory.
 * Outside withWriteOrigin the directory is the trusted directory of the call (trustedDirectory).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { trustedDirectory } from './trusted-directory.js';

const origin = new AsyncLocalStorage<string>();

/** Runs `fn` with `directory` as the write origin, for everything `fn` starts, including the work after its await. */
export function withWriteOrigin<T>(directory: string, fn: () => T): T {
  return origin.run(directory, fn);
}

/** The directory the current write comes from: the one set by withWriteOrigin, else the trusted directory of the call. */
export function writeOrigin(): string {
  return origin.getStore() ?? trustedDirectory();
}
