/**
 * The facts saved before a compaction, read back by SessionStart after it (OMC_MEMORY_FLUSH=active). The hooks module writes
 * <jev state dir>/memory-flush/<session>.md (scripts/lib/omc-compaction-extras.mjs names the file); this reads it into one block.
 * Advisory: a missing or unreadable file gives null, and nothing is read with the switch off. A file that is read is removed, so the
 * facts go back once, after the compaction they were saved for.
 */

import { readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import { memoryFlushBlock, memoryFlushFileName, memoryFlushModeOf } from './omc-compaction-extras.mjs';

// The `.omc` directory of hand-written configuration and of the home folder; it is not the state root that OMC_STATE_DIR moves.
const OMC_CONFIG_DIR = '.omc';

/** The block for `sessionId`, or null. `env` is the process environment and `home` the home directory (the hooks module's state dir). */
export function memoryFlushRestoreBlock(env, home, sessionId) {
  if (memoryFlushModeOf(env.OMC_MEMORY_FLUSH) !== 'active' || !sessionId) return null;
  const stateDir = env.OMC_JEV_LOG_DIR || join(home, OMC_CONFIG_DIR, 'state', 'jev');
  const file = join(stateDir, 'memory-flush', memoryFlushFileName(sessionId));
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try {
    unlinkSync(file);
  } catch {
    // Already gone: nothing to remove.
  }
  return memoryFlushBlock(text);
}
