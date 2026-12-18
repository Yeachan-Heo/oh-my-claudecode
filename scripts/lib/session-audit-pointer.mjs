// The pointer to the last session premise audit (D2-14). scripts/session-audit-verdict.mjs writes
// <state root>/audits/latest.json {sessionId, verdictPath, verdict, consumed: false}. A session start after /clear takes
// the pointer once: the text for the start context is returned and the file is marked consumed, so the next start does
// not show it again. A start from any other source never calls this function.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Returns the [SESSION AUDIT] block, or null when there is no unconsumed verdict.
export function takeAuditPointer(omcRoot) {
  const file = join(omcRoot, 'audits', 'latest.json');
  let latest;
  try { latest = JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
  if (!latest || typeof latest !== 'object' || latest.consumed !== false) return null;
  if (typeof latest.verdictPath !== 'string' || typeof latest.verdict !== 'string') return null;
  writeFileSync(file, `${JSON.stringify({ ...latest, consumed: true })}\n`, { mode: 0o600 });
  return `[SESSION AUDIT] The last premise audit of session ${latest.sessionId} gave ${latest.verdict}. Its verdict is in ${latest.verdictPath}; read it before continuing the work it judged.`;
}
