/**
 * The facts saved before a compaction, read back by SessionStart after it (OMC_MEMORY_FLUSH=active). The hooks module writes
 * <jev state dir>/memory-flush/<session>.md (scripts/lib/omc-compaction-extras.mjs names the file). Reading gives one start block
 * (scripts/lib/start-blocks.mjs shape); the file is removed only when that block is confirmed, i.e. once the SessionStart context carries it whole.
 * Advisory: a missing or unreadable file gives null, and nothing is read with the switch off.
 */

import { readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import { memoryFlushBlock, memoryFlushFileName, memoryFlushModeOf } from './omc-compaction-extras.mjs';
import { userOmcDir } from './state-root.mjs';

/**
 * The start block for `sessionId` ({ full, short, commit }), or null. `env` is the process environment and `home` the home directory
 * (the hooks module's state dir). Reading leaves the file in place; `commit` removes it.
 */
export function readMemoryFlushRestore(env, home, sessionId) {
  if (memoryFlushModeOf(env.OMC_MEMORY_FLUSH) !== 'active' || !sessionId) return null;
  const stateDir = env.OMC_JEV_LOG_DIR || join(userOmcDir(home), 'state', 'jev');
  const file = join(stateDir, 'memory-flush', memoryFlushFileName(sessionId));
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const full = memoryFlushBlock(text);
  if (!full) {
    // A file without text holds nothing to restore, so it goes as it is read.
    removeFile(file);
    return null;
  }
  return { full, short: null, commit: () => removeFile(file) };
}

function removeFile(file) {
  try {
    unlinkSync(file);
  } catch {
    // Already gone: nothing to remove.
  }
}
