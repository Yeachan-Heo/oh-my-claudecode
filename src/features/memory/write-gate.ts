import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { offRecordMarkedSync } from '../../../scripts/lib/off-record-gate.mjs';

/**
 * Why a memory write is refused, or null when it may go on. Without the memory switch (OMC_MEMORY) nothing is refused, whatever
 * OMC_OFF_RECORD says. With it, a session that is off-record writes nothing: the check reads the session's marker on every
 * call, so a write tool does not depend on a hook having run. A session without an id has no marker to read, so it is not refused here.
 */
export function memoryWriteRefusal(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!memorySwitch('memory', env)) return null;
  if (!offRecordMarkedSync(env.CLAUDE_CODE_SESSION_ID, env)) return null;
  return 'Memory write refused: this session is off-record. Send `omc: on-record` as the first line of a prompt to write again. Reading still works.';
}
