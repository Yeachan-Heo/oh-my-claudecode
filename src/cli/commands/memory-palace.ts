/**
 * `omc memory palace [--out <file>] [--people]`: writes the memory palace as one local HTML file and prints its path
 * and counts. Needs OMC_MEMORY_PALACE=1. The page holds the memory, so nothing from it is printed.
 */

import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { collectPalaceData } from '../../features/memory-palace/collect.js';
import { renderPalaceHtml } from '../../features/memory-palace/render.js';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { memoryStateRoot } from '../../lib/memory-location.js';

interface LoggerLike {
  log: (message?: unknown) => void;
  error: (message?: unknown) => void;
}

/** True when the memory palace is on: OMC_MEMORY_PALACE=1. */
export function palaceEnabled(): boolean {
  return process.env.OMC_MEMORY_PALACE === '1';
}

/** Directories this command creates hold memory: only the owner may read them. */
const PRIVATE_DIR_MODE = 0o700;

export async function memoryPalaceCommand(
  root: string,
  options: { out?: string; people?: boolean },
  logger: LoggerLike = console,
  now: Date = new Date(),
): Promise<number> {
  if (!palaceEnabled()) {
    logger.error('omc memory palace needs OMC_MEMORY_PALACE=1');
    return 1;
  }
  let stateRoot: string;
  try {
    stateRoot = memoryStateRoot(root);
  } catch (error) {
    // A refused location is reported before any file is created.
    logger.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  const defaultDir = join(stateRoot, 'memory', 'palace');
  const file = options.out ? resolve(options.out) : join(defaultDir, `palace-${now.toISOString().slice(0, 10)}.html`);
  const data = await collectPalaceData(root, { people: options.people === true });

  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  if (dir === defaultDir) chmodSync(dir, PRIVATE_DIR_MODE);
  // The temporary file is created 0600 and renamed over the target, so the page is 0600 without a mode argument.
  atomicWriteFileSync(file, renderPalaceHtml(data));

  logger.log(`palace: ${file}`);
  logger.log(`pages ${data.pages.length}, claims ${data.claims.length}, commits ${data.history.commits.length}, conflicts ${data.conflicts.length}`);
  return 0;
}
