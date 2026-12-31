/**
 * The interruption a session record names. It lives apart from offers.ts, which imports zod, because scan.ts needs it and scan.ts is
 * loaded by the status line. This module imports only node built-ins at run time; the record type is a type-only import.
 */

import { createHash } from 'node:crypto';
import type { RecoverRecord } from '../../../scripts/lib/session-recover.mjs';

/**
 * The interruption a session record names: sha256 of its host pid, host start, boot time and `hostUnreadable` (true or false; a record
 * without the field is false). The flag is part of it: clearing an unreadable host leaves the other three fields as they were.
 */
export function interruptionOfRecord(record: RecoverRecord | null): string {
  const fields = [record?.hostPid, record?.hostStart, record?.bootTime, record?.hostUnreadable === true].map(String).join('|');
  return createHash('sha256').update(fields).digest('hex');
}
