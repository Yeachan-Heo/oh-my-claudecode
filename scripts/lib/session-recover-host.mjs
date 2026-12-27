/**
 * Detached Windows reader of the claude host (recordSessionForRecovery in session-recover.mjs). The SessionStart hook starts it
 * with: <omcRoot> <sid> <startToken> <hookPid> <runnerParentPid> <writtenAtMs>. It reads the process table once, writes the host
 * into the record of that start, and exits. Its output goes nowhere.
 */

import { readHostIntoRecord } from './session-recover.mjs';

const [omcRoot, sid, startToken, hookPid, runnerParent, writtenAt] = process.argv.slice(2);
try {
  readHostIntoRecord({
    omcRoot,
    sid,
    startToken,
    hookPid: Number(hookPid),
    runnerParent: Number(runnerParent),
    writtenAt: Number(writtenAt),
  });
} catch {
  // The record keeps hostUnreadable: the session is shown as unknown, never as one without a host.
}
