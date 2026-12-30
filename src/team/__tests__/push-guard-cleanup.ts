import { chmodSync, readdirSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Removes a test root that may hold external worker push guard directories. Those directories are read-only
 * (0555), and a worker that is not root cannot remove their files, so every directory under the root is made
 * writable first. Root ignores the mode, which is why a root-only run does not show the failure.
 */
export function removeWithPushGuards(root: string): void {
  makeDirsWritable(root);
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

/**
 * Async teardown for a test root that background writes may still reach: rm retries let those writes finish between attempts.
 */
export async function removeWithPushGuardsAsync(root: string): Promise<void> {
  makeDirsWritable(root);
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

function makeDirsWritable(path: string): void {
  let entries;
  try {
    entries = readdirSync(path, { withFileTypes: true });
  } catch {
    return;
  }
  chmodSync(path, 0o755);
  for (const entry of entries) {
    if (entry.isDirectory()) makeDirsWritable(join(path, entry.name));
  }
}
