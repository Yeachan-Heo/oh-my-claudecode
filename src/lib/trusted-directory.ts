/**
 * The trusted directory of one call: the project the host bound the call to.
 *
 * Set by the host with withTrustedDirectory and read by trustedDirectory. The
 * value lives in AsyncLocalStorage, so concurrent calls, including ones that
 * interleave at await points, each see their own directory and process.cwd()
 * is never changed. A model-supplied workingDirectory is a path inside the
 * trusted directory; it never sets the trusted directory itself.
 *
 * Without a surrounding withTrustedDirectory, trustedDirectory() is
 * process.cwd(), so callers that never opt in behave exactly as before.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { isAbsolute } from 'node:path';

const trustedDirectoryStorage = new AsyncLocalStorage<string>();

/** Run `fn` with `directory` as the trusted directory for every call it makes, including after its awaits. */
export function withTrustedDirectory<T>(directory: string, fn: () => T): T {
  if (!isAbsolute(directory)) {
    throw new Error(`withTrustedDirectory needs an absolute directory, got '${directory}'.`);
  }
  return trustedDirectoryStorage.run(directory, fn);
}

/** The trusted directory of the current call, or process.cwd() when no caller set one. */
export function trustedDirectory(): string {
  return trustedDirectoryStorage.getStore() ?? process.cwd();
}
