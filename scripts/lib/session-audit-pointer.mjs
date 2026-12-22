// The pointer to the last session premise audit. scripts/session-audit-verdict.mjs writes
// <state root>/audits/latest.json {sessionId, verdictPath, verdict, consumed: false}. A session start after /clear prepares
// the [SESSION AUDIT] text; the pointer is marked consumed only once the complete block survives context selection and
// only if the pointer is still the same verdict that was delivered. Publication and consumption take the same file lock,
// so a newer audit published while SessionStart is still building its context is never overwritten or consumed by an
// older claim. A start from any other source never calls this function.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync, withStateFileLockSync } from './atomic-write.mjs';

const pointerIdentity = (latest) => JSON.stringify([latest.sessionId ?? null, latest.verdictPath ?? null, latest.verdict ?? null]);

// Returns { text, commit } for the unconsumed verdict, or null when there is no unconsumed verdict. commit() marks the
// pointer consumed only when the file still carries the same verdict; the caller runs it only after the complete block is
// in the final SessionStart context.
export function prepareAuditPointer(omcRoot) {
  const file = join(omcRoot, 'audits', 'latest.json');
  const read = withStateFileLockSync(file, () => {
    let latest;
    try { latest = JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
    if (!latest || typeof latest !== 'object' || latest.consumed !== false) return null;
    if (typeof latest.verdictPath !== 'string' || typeof latest.verdict !== 'string') return null;
    return latest;
  });
  const latest = read.acquired || read.callbackRan ? read.value : null;
  if (!latest) return null;
  const identity = pointerIdentity(latest);
  const text = `[SESSION AUDIT] The last premise audit of session ${latest.sessionId} gave ${latest.verdict}. Its verdict is in ${latest.verdictPath}; read it before continuing the work it judged.`;
  let claimed = false;
  return {
    text,
    commit() {
      if (claimed) return false;
      const result = withStateFileLockSync(file, () => {
        let current;
        try { current = JSON.parse(readFileSync(file, 'utf8')); } catch { return false; }
        if (!current || typeof current !== 'object' || current.consumed !== false) return false;
        if (pointerIdentity(current) !== identity) return false;
        atomicWriteFileSync(file, `${JSON.stringify({ ...current, consumed: true })}\n`);
        return true;
      });
      const done = Boolean(result.value && (result.acquired || result.callbackRan));
      if (done) claimed = true;
      return done;
    },
  };
}
