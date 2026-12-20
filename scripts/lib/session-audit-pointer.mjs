// The pointer to the last session premise audit. scripts/session-audit-verdict.mjs writes
// <state root>/audits/latest.json {sessionId, verdictPath, verdict, consumed: false}. A session start after /clear prepares
// the [SESSION AUDIT] text; the pointer is marked consumed only once the complete block survives context selection, so the
// next start does not show it again and a budget-dropped block stays available for a later start. A start from any other
// source never calls this function.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Returns { text, commit } for the unconsumed verdict, or null when there is no unconsumed verdict. commit() marks the
// pointer consumed; the caller runs it only after the complete block is in the final SessionStart context.
export function prepareAuditPointer(omcRoot) {
  const file = join(omcRoot, 'audits', 'latest.json');
  let latest;
  try { latest = JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
  if (!latest || typeof latest !== 'object' || latest.consumed !== false) return null;
  if (typeof latest.verdictPath !== 'string' || typeof latest.verdict !== 'string') return null;
  const text = `[SESSION AUDIT] The last premise audit of session ${latest.sessionId} gave ${latest.verdict}. Its verdict is in ${latest.verdictPath}; read it before continuing the work it judged.`;
  let claimed = false;
  return {
    text,
    commit() {
      if (claimed) return;
      writeFileSync(file, `${JSON.stringify({ ...latest, consumed: true })}\n`, { mode: 0o600 });
      claimed = true;
    },
  };
}
