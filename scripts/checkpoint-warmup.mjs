#!/usr/bin/env node

/**
 * Indexes the untracked files of a repository in the background, so that the next turn's snapshot starts from that index.
 * Started detached by startCheckpointWarmup (lib/checkpoint-warmup-launch.mjs); the attempt limits are the index module's.
 * Usage: checkpoint-warmup.mjs <directory> [maxFileBytes]. A failure exits 0: the warm-up is best effort, and the turns keep no point as before.
 */

import { setPriority } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();
try {
  // The indexing yields the CPU to the work of the user.
  setPriority(process.pid, 10);
} catch {
  // The priority stays normal.
}

const maxBytes = Number(process.argv[3]);
const maxFileBytes = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : undefined;

try {
  const checkpoint = await import(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'features', 'checkpoint', 'index.js')).href);
  await checkpoint.warmSnapshotIndex(process.argv[2], { shadowFallback: true, maxFileBytes });
} catch {
  // Nothing to report: the next snapshot of the repository does the same work again.
}
