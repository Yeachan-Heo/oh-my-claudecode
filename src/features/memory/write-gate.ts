import { offRecordMarkedSync } from '../../../scripts/lib/off-record-gate.mjs';

/**
 * Why a memory write is refused, or null when it may go on. A session that is off-record while the memory switch is on
 * writes nothing: the check reads the session's marker on every call, so a write tool does not depend on a hook having
 * run. Without the switch nothing is refused. A session without an id has no marker to read, so it is not refused here.
 */
export function memoryWriteRefusal(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!offRecordMarkedSync(env.CLAUDE_CODE_SESSION_ID, env)) return null;
  return 'Memory write refused: this session is off-record. Send `omc: on-record` as the first line of a prompt to write again. Reading still works.';
}
