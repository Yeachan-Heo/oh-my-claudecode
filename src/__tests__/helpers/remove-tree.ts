import { rmSync } from 'node:fs';

/**
 * Removes a test directory that a detached helper of a hook may still write to. The `maxRetries` of `rmSync` only retries after one recursive pass, so
 * the whole removal runs again until the helper has ended, for at most 8 seconds.
 */
export function removeTree(directory: string): void {
  const deadline = Date.now() + 8_000;
  for (;;) {
    try {
      rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
  }
}
