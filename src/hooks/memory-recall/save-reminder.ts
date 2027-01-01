/**
 * The save reminder of the recall hook. Before a compaction the summary is asked to list the decisions of the conversation that
 * are not saved yet, and to propose saving them. It is an instruction to the model, not stored text, so the hook prints it outside
 * the untrusted-data envelope. It is given only with OMC_MEMORY=1, while the recall is not off, in a session that is not
 * off-record, and in a directory that has a memory location. It reads the session state and writes nothing.
 */

import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { offRecordMarkedSync } from '../../../scripts/lib/off-record-gate.mjs';
import { resolveSessionMemoryRoot } from '../project-memory/root.js';
import type { HookTarget } from './bridge.js';

/** The instruction added to the summary before a compaction. */
export const SAVE_REMINDER =
  "Before this conversation is compacted, list the decisions made in it that are not saved to memory yet, and propose saving each one with memory_save. Do not save without the user's approval.";

/**
 * The instruction for the summary before a compaction, or null when it is withheld. A failure withholds it too: the reminder is
 * best effort and never blocks the compaction.
 */
export function recallSaveReminder(target: HookTarget): string | null {
  try {
    if (!memorySwitch('memory', process.env)) return null;
    if (memorySwitch('recall', process.env) === 'off') return null;
    if (offRecordMarkedSync(target.sessionId)) return null;
    return resolveSessionMemoryRoot(target.cwd).ok ? SAVE_REMINDER : null;
  } catch {
    return null;
  }
}
