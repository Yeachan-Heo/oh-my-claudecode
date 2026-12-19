// Spec approval gate for the PreToolUse hook (Skill calls).
// A spec crystallized by deep-interview is approved by its content: the spec-approval state holds the
// absolute spec path and the sha256 recorded at approval time. It is its own state file, so the release write of
// deep-interview state (which replaces that file) cannot erase the approval. Before an execution skill starts, the hash
// is recomputed from the file on disk; a difference refuses the skill until the spec is approved again.
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { isAbsolute, join } from 'path';

const EXECUTION_SKILLS = new Set(['autopilot', 'ralph', 'team', 'ultragoal']);
const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;

// The recovery step is named in the reason: the approval is kept until it is approved again or cleared.
export const SPEC_CHANGED_REASON = 'spec changed after approval, approve it again, or clear the approval with state_clear(mode="spec-approval")';
export const SPEC_MISSING_REASON = 'approved spec file is missing, approve it again, or clear the approval with state_clear(mode="spec-approval")';

function readApprovalState(omcRoot, sessionId) {
  const stateDir = join(omcRoot, 'state');
  const path = sessionId && SESSION_ID_PATTERN.test(sessionId)
    ? join(stateDir, 'sessions', sessionId, 'spec-approval-state.json')
    : join(stateDir, 'spec-approval-state.json');
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * @param {string} omcRoot - the .omc state root (resolveOmcStateRoot)
 * @param {string} sessionId - the hook session id
 * @param {string} skillName - the skill name, with or without the plugin prefix
 * @returns {{allowed: true} | {allowed: false, reason: string}}
 */
export function checkApprovedSpec(omcRoot, sessionId, skillName) {
  const normalized = String(skillName || '').toLowerCase().replace(/^oh-my-claudecode:/, '');
  if (!EXECUTION_SKILLS.has(normalized)) return { allowed: true };

  const approval = readApprovalState(omcRoot, sessionId);
  const approvedPath = approval?.approved_spec_path;
  const approvedSha = approval?.approved_spec_sha256;
  if (typeof approvedPath !== 'string' || typeof approvedSha !== 'string') return { allowed: true };

  if (!isAbsolute(approvedPath)) return { allowed: false, reason: SPEC_MISSING_REASON };
  let content;
  try {
    content = readFileSync(approvedPath);
  } catch {
    return { allowed: false, reason: SPEC_MISSING_REASON };
  }
  const digest = createHash('sha256').update(content).digest('hex');
  return digest === approvedSha.toLowerCase() ? { allowed: true } : { allowed: false, reason: SPEC_CHANGED_REASON };
}
