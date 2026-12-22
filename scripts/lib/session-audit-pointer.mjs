// The pointer to the last session premise audit. scripts/session-audit-verdict.mjs writes
// <state root>/audits/latest.json {sessionId, verdictPath, verdict, publishedAt, consumed: false}. A session start after /clear prepares
// the [SESSION AUDIT] text; the pointer is marked consumed only once the complete block survives context selection and
// only if the pointer is still the same verdict that was delivered. Publication and consumption take the same file lock,
// so a newer audit published while SessionStart is still building its context is never overwritten or consumed by an
// older claim. A start from any other source never calls this function.
// A pointer is shown only when its verdict is one of the audit words, its verdictPath lies under <state root>/audits and it was
// published within AUDIT_POINTER_MAX_AGE_MS: one pointer serves the whole state root, so an old unconsumed verdict would otherwise
// reach a later /clear of another session.
import { readFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { atomicWriteFileSync, withStateFileLockSync } from './atomic-write.mjs';

// The verdict words of the audit profile (advisor-verdict.cjs, profile `audit`).
const AUDIT_VERDICTS = new Set(['OKAY', 'ITERATE', 'REJECT', 'INSUFFICIENT_EVIDENCE']);
const AUDIT_POINTER_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const pointerIdentity = (latest) => JSON.stringify([latest.sessionId ?? null, latest.verdictPath ?? null, latest.verdict ?? null]);

// True when the path is a file below the audits directory.
function isUnderAudits(auditsDir, path) {
  if (!isAbsolute(path)) return false;
  const rel = relative(auditsDir, path);
  return rel !== '' && !isAbsolute(rel) && rel.split(sep)[0] !== '..';
}

// Returns { text, commit } for the unconsumed verdict, or null when there is no unconsumed verdict. commit() marks the
// pointer consumed only when the file still carries the same verdict; the caller runs it only after the complete block is
// in the final SessionStart context.
export function prepareAuditPointer(omcRoot) {
  const auditsDir = join(omcRoot, 'audits');
  const file = join(auditsDir, 'latest.json');
  const read = withStateFileLockSync(file, () => {
    let latest;
    try { latest = JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
    if (!latest || typeof latest !== 'object' || latest.consumed !== false) return null;
    if (typeof latest.verdictPath !== 'string' || typeof latest.verdict !== 'string') return null;
    if (!AUDIT_VERDICTS.has(latest.verdict) || !isUnderAudits(auditsDir, latest.verdictPath)) return null;
    if (typeof latest.publishedAt !== 'string') return null;
    const published = Date.parse(latest.publishedAt);
    if (!Number.isFinite(published) || Date.now() - published > AUDIT_POINTER_MAX_AGE_MS) return null;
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
