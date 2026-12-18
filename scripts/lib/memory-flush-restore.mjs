/**
 * The facts saved before a compaction, read back by SessionStart after it (OMC_MEMORY_FLUSH=active). The hooks module writes
 * <jev state dir>/memory-flush/<session>.md (scripts/lib/omc-compaction-extras.mjs names the file); this reads it into one block.
 * Advisory: a missing or unreadable file gives null, and nothing is read with the switch off.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { memoryFlushBlock, memoryFlushFileName, memoryFlushModeOf } from './omc-compaction-extras.mjs';

/** The block for `sessionId`, or null. `env` is the process environment and `home` the home directory (the hooks module's state dir). */
export function memoryFlushRestoreBlock(env, home, sessionId) {
  if (memoryFlushModeOf(env.OMC_MEMORY_FLUSH) !== 'active' || !sessionId) return null;
  const stateDir = env.OMC_JEV_LOG_DIR || join(home, '.omc', 'state', 'jev');
  let text;
  try {
    text = readFileSync(join(stateDir, 'memory-flush', memoryFlushFileName(sessionId)), 'utf8');
  } catch {
    return null;
  }
  return memoryFlushBlock(text);
}
