/**
 * Ralph Verifier
 *
 * Adds architect verification to ralph completion claims.
 * When ralph claims completion, an architect verification phase is triggered.
 *
 * Flow:
 * 1. Ralph claims task is complete
 * 2. System enters verification mode
 * 3. Architect agent is invoked to verify the work
 * 4. If architect approves -> truly complete, use /oh-my-claudecode:cancel to exit
 * 5. If architect finds flaws -> continue ralph with architect feedback
 */

import { randomUUID } from 'crypto';
import { existsSync, readFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { resolveSessionStatePaths, ensureSessionStateDir, getOmcRoot } from '../../lib/worktree-paths.js';
import { clearStateFileLocked, clearStateFileLockedIf, writeStateFileLocked, writeStateFileLockedCreateIf, writeStateFileLockedIf } from '../../lib/mode-state-io.js';
import { formatOmcCliInvocation } from '../../utils/omc-cli-rendering.js';
import { getPrdGoverningCriteriaRevision, getStoryGoverningCriteriaRevision, readPrd, type UserStory } from './prd.js';
import type { RalphCriticMode } from './loop.js';

export interface VerificationState {
  /** Whether verification is pending */
  pending: boolean;
  /** The completion claim that triggered verification */
  completion_claim: string;
  /** Number of verification attempts */
  verification_attempts: number;
  /** Max verification attempts before force-accepting */
  max_verification_attempts: number;
  /** Architect feedback from last verification */
  architect_feedback?: string;
  /** Whether architect approved */
  architect_approved?: boolean;
  /** Timestamp of verification request */
  requested_at: string;
  /** Original ralph task */
  original_task: string;
  /** Whether this verification is gating a single story or full completion */
  verification_scope?: 'story' | 'completion';
  /** Story under review when verification_scope === 'story' */
  story_id?: string;
  /** Reviewer mode to use for verification */
  critic_mode?: RalphCriticMode;
  /** Unique request id used to correlate approvals to the current verification attempt */
  request_id?: string;
  /** Keys of the rejections already counted as attempts of this request, so one rejection costs one attempt. */
  counted_rejections?: string[];
  /** Canonical criteria revision submitted to the reviewer for a story. */
  criteria_revision?: string;
}

const DEFAULT_MAX_VERIFICATION_ATTEMPTS = 3;
const DEFAULT_RALPH_CRITIC_MODE: RalphCriticMode = 'architect';

function createVerificationRequestId(): string {
  return randomUUID();
}

function getCriticMode(mode?: RalphCriticMode): RalphCriticMode {
  return mode ?? DEFAULT_RALPH_CRITIC_MODE;
}

function getCriticLabel(mode?: RalphCriticMode): string {
  switch (getCriticMode(mode)) {
    case 'critic':
      return 'Critic';
    case 'codex':
      return 'Codex critic';
    default:
      return 'Architect';
  }
}

function getVerificationAgentStep(mode?: RalphCriticMode): string {
  switch (getCriticMode(mode)) {
    case 'critic':
      return `1. **Spawn Critic Agent** for verification:
   \`\`\`
   Task(subagent_type="critic", prompt="Critically review this task completion claim...")
   \`\`\``;
    case 'codex':
      return `1. **Run an external Codex critic review**:
   \`\`\`
   ${formatOmcCliInvocation('ask codex --agent-prompt critic "<verification prompt covering the task, completion claim, and acceptance criteria>"')}
   \`\`\`
   Use the Codex output as the reviewer verdict before deciding pass/fix. A Codex run started in the background sends its own completion notice; while one is still running, wait for that notice and do not start a second run.`;
    default:
      return `1. **Spawn Architect Agent** for verification:
   \`\`\`
   Task(subagent_type="architect", prompt="Verify this task completion claim...")
   \`\`\``;
  }
}

/**
 * Get verification state file path
 * When sessionId is provided, uses session-scoped path.
 */
function getVerificationStatePath(directory: string, sessionId?: string): string {
  if (sessionId) {
    return resolveSessionStatePaths('ralph-verification', sessionId, directory).sessionScoped;
  }
  return join(getOmcRoot(directory), 'ralph-verification.json');
}

/**
 * Read verification state
 * @param sessionId - When provided, reads from session-scoped path only (no legacy fallback)
 */
export function readVerificationState(directory: string, sessionId?: string): VerificationState | null {
  const statePath = getVerificationStatePath(directory, sessionId);
  if (!existsSync(statePath)) {
    return null;
  }
  try {
    const state = JSON.parse(readFileSync(statePath, 'utf-8')) as VerificationState;
    if (!state.request_id) {
      const requestId = createVerificationRequestId();
      const result = writeStateFileLockedIf(
        statePath,
        current => !current.request_id,
        current => ({ ...current, request_id: requestId }),
      );
      if (result === 'written') state.request_id = requestId;
      else if (result === 'skipped') return readVerificationState(directory, sessionId);
      else return null;
    }
    return state;
  } catch {
    return null;
  }
}

/**
 * Write verification state
 */
export function writeVerificationState(directory: string, state: VerificationState, sessionId?: string): boolean {
  const statePath = getVerificationStatePath(directory, sessionId);

  if (sessionId) {
    ensureSessionStateDir(sessionId, directory);
  } else {
    const stateDir = getOmcRoot(directory);
    if (!existsSync(stateDir)) {
      try {
        mkdirSync(stateDir, { recursive: true });
      } catch {
        return false;
      }
    }
  }

  return writeStateFileLocked(statePath, state as unknown as Record<string, unknown>);
}

/**
 * Clear verification state
 * @param sessionId - When provided, clears session-scoped state only
 */
export function clearVerificationState(directory: string, sessionId?: string): boolean {
  const statePath = getVerificationStatePath(directory, sessionId);
  return clearStateFileLocked(statePath);
}

/** Clear only the verification request whose approval was consumed. */
export function consumeVerificationRequest(
  directory: string,
  requestId: string | undefined,
  sessionId?: string,
): boolean {
  if (!requestId) return false;
  return clearStateFileLockedIf(
    getVerificationStatePath(directory, sessionId),
    current => current.request_id === requestId,
  ) === 'cleared';
}

/** Restore a consumed verification request only when no newer request exists. */
export function restoreVerificationRequestIfAbsent(
  directory: string,
  state: VerificationState,
  sessionId?: string,
): boolean {
  const result = writeStateFileLockedCreateIf(
    getVerificationStatePath(directory, sessionId),
    current => current === null,
    () => state as unknown as Record<string, unknown>,
  );
  return result === 'written';
}

/**
 * Start verification process
 */
export function startVerification(
  directory: string,
  completionClaim: string,
  originalTask: string,
  criticMode?: RalphCriticMode,
  sessionId?: string,
  currentStory?: UserStory
): VerificationState {
  const state: VerificationState = {
    pending: true,
    completion_claim: completionClaim,
    verification_attempts: 0,
    max_verification_attempts: DEFAULT_MAX_VERIFICATION_ATTEMPTS,
    requested_at: new Date().toISOString(),
    original_task: originalTask,
    verification_scope: currentStory ? 'story' : 'completion',
    story_id: currentStory?.id,
    critic_mode: getCriticMode(criticMode),
    request_id: createVerificationRequestId(),
    criteria_revision: currentStory
      ? currentStory.governingCriteriaRevision ?? getStoryGoverningCriteriaRevision(currentStory)
      : (() => {
        const prd = readPrd(directory, sessionId);
        return prd ? getPrdGoverningCriteriaRevision(prd) : undefined;
      })(),
  };

  if (sessionId) {
    ensureSessionStateDir(sessionId, directory);
  } else {
    mkdirSync(getOmcRoot(directory), { recursive: true });
  }
  const statePath = getVerificationStatePath(directory, sessionId);
  const result = writeStateFileLockedCreateIf(
    statePath,
    current => current === null,
    () => state as unknown as Record<string, unknown>,
  );
  if (result === 'skipped') return readVerificationState(directory, sessionId) ?? state;
  return state;
}

/**
 * Record architect feedback. `rejectionKey` names the reviewer run that gave it: a rejection already counted for this request
 * is not counted again.
 */
export function recordArchitectFeedback(
  directory: string,
  approved: boolean,
  feedback: string,
  sessionId: string | undefined,
  rejectionKey: string
): VerificationState | null {
  const state = readVerificationState(directory, sessionId);
  if (!state) {
    return null;
  }

  state.verification_attempts += 1;
  state.architect_approved = approved;
  state.architect_feedback = feedback;
  state.counted_rejections = [...(state.counted_rejections ?? []), rejectionKey];

  if (approved) {
    // Clear state on approval
    clearVerificationState(directory, sessionId);
    return { ...state, pending: false };
  }

  // Check if max attempts reached
  if (state.verification_attempts >= state.max_verification_attempts) {
    clearVerificationState(directory, sessionId);
    return { ...state, pending: false };
  }

  // Continue verification loop
  writeVerificationState(directory, state, sessionId);
  return state;
}

/**
 * Generate architect verification prompt
 * When a currentStory is provided, includes its specific acceptance criteria for targeted verification.
 */
export function getArchitectVerificationPrompt(state: VerificationState, currentStory?: UserStory): string {
  const criticLabel = getCriticLabel(state.critic_mode);
  const approvalTag = `<ralph-approved critic="${getCriticMode(state.critic_mode)}" request-id="${state.request_id}"${state.story_id ? ` story-id="${state.story_id}"` : ''}>VERIFIED_COMPLETE</ralph-approved>`;
  const amendmentLedger = currentStory?.criterionAmendments?.length
    ? `

**Amended/Superseded Criteria (evidence ledger — original criteria retained):**
${currentStory.criterionAmendments.map((a, i) => `${i + 1}. ~~${a.original}~~ — ${a.kind === 'replaced' ? `replaced by: ${a.replacement}` : 'superseded'} (reason: ${a.reason}; evidence: ${a.evidence}; authority: ${a.authority}; at: ${a.timestamp})`).join('\n')}
Verify that each amendment is justified by its cited evidence and that the active criteria below are the ones that govern.
`
    : '';
  const storySection = currentStory ? `
**Current Story: ${currentStory.id} - ${currentStory.title}**
${currentStory.description}

**Acceptance Criteria to Verify:**
${currentStory.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}
${amendmentLedger}
IMPORTANT: This review gates Ralph's progression to the next story/complete state. Verify EACH acceptance criterion above is met. Do not verify based on general impressions — check each criterion individually with concrete evidence.
` : '';

  return `<ralph-verification>

[${criticLabel.toUpperCase()} VERIFICATION REQUIRED - Attempt ${state.verification_attempts + 1}/${state.max_verification_attempts}]

The agent claims the task is complete. Before accepting, YOU MUST verify with ${criticLabel}.

**Original Task:**
${state.original_task}

**Completion Claim:**
${state.completion_claim}

${state.architect_feedback ? `**Previous ${criticLabel} Feedback (rejected):**\n${state.architect_feedback}\n` : ''}
${storySection}
## MANDATORY VERIFICATION STEPS

${getVerificationAgentStep(state.critic_mode)}

2. **${criticLabel} must check:**${currentStory ? `
   - Verify EACH acceptance criterion listed above is met with fresh evidence
   - Run the relevant tests/builds to confirm criteria pass` : `
   - Are ALL requirements from the original task met?
   - Is the implementation complete, not partial?`}
   - Are there any obvious bugs or issues?
   - Does the code compile/run without errors?
   - Are tests passing (if applicable)?
   - Return ONLY a concise review summary under 100 words with verdict, evidence highlights, files checked, and blockers. If you approve, the summary must contain the exact approval tag \`${approvalTag}\` on its own line. Do not paste long logs inline.

3. **Based on ${criticLabel}'s response:**
   - If APPROVED: the approval tag \`${approvalTag}\` is in the reviewer's report. Do not output it yourself; run \`/oh-my-claudecode:cancel\` to cleanly exit
   - If REJECTED: Continue working on the identified issues

</ralph-verification>

---

`;
}

/**
 * Generate continuation prompt after architect rejection
 */
export function getArchitectRejectionContinuationPrompt(state: VerificationState): string {
  const criticLabel = getCriticLabel(state.critic_mode);
  return `<ralph-continuation-after-rejection>

[${criticLabel.toUpperCase()} REJECTED - Continue Working]

${criticLabel} found issues with your completion claim. You must address them.

**${criticLabel} Feedback:**
${state.architect_feedback}

**Original Task:**
${state.original_task}

## INSTRUCTIONS

1. Address ALL issues identified by ${criticLabel}
2. Do NOT claim completion again until issues are fixed${state.story_id ? `, and do not progress story ${state.story_id} until it passes review` : ''}
3. When truly done, another ${criticLabel} verification will be triggered
4. After ${criticLabel} approves, run \`/oh-my-claudecode:cancel\` to cleanly exit

Continue working now.

</ralph-continuation-after-rejection>

---

`;
}

/**
 * Check if text contains architect approval
 */
function extractApprovalAttribute(attributes: string, attributeName: string): string | undefined {
  const match = new RegExp(`\\b${attributeName}=(["'])(.*?)\\1`, 'i').exec(attributes);
  return match?.[2];
}

function stripInjectedApprovalExamples(text: string): string {
  return text
    .replace(/<ralph-verification>[\s\S]*?<\/ralph-verification>/gi, ' ')
    // Fenced code blocks, as in Markdown: a backtick opener's info string has no backtick, a closer
    // is at least as long as its opener, and an unclosed fence runs to the end of the text.
    .replace(/^[ \t]*(?:(`{3,})(?=[^`\n]*$)[^\n]*\n[\s\S]*?(?:^[ \t]*\1`*[ \t]*$|(?![\s\S]))|(~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\2~*[ \t]*$|(?![\s\S])))/gm, ' ')
    .replace(/`<(?:architect-approved|ralph-approved)\b[\s\S]*?<\/(?:architect-approved|ralph-approved)>`/gi, ' ');
}

export function detectArchitectApproval(
  text: string,
  expected?: Pick<VerificationState, 'request_id' | 'story_id'>
): boolean {
  const sanitizedText = stripInjectedApprovalExamples(text);
  // The closing tag must repeat the opening tag name, and the body must be exactly VERIFIED_COMPLETE.
  const matches = sanitizedText.matchAll(/<(architect-approved|ralph-approved)\b([^>]*)>\s*VERIFIED_COMPLETE\s*<\/\1>/gi);

  for (const match of matches) {
    const attributes = match[2] ?? '';

    if (!expected) {
      return true;
    }

    if (!expected.request_id) {
      continue;
    }

    const requestId = extractApprovalAttribute(attributes, 'request-id');
    if (requestId !== expected.request_id) {
      continue;
    }

    if (expected.story_id) {
      const storyId = extractApprovalAttribute(attributes, 'story-id');
      if (storyId !== expected.story_id) {
        continue;
      }
    }

    return true;
  }

  return false;
}

// A failure keyword preceded by a negation or a resolution word, with at most two words between
// them on the same line and sentence ("No issues found", "zero bugs detected", "fixed the bug found"),
// is not a rejection. A standalone 0 counts; a version such as v1.0 does not.
const NEGATION_CONTEXT = String.raw`(?<!(?:\b(?:no|nothing|zero|none|without|fixed|resolved)\b|(?<![\w.-])0(?![\w-]|\.\d))(?:[^\S\n]+[^\s.;:!?,]+){0,2}[^\S\n]+)`;

/**
 * Rejection wording the detector recognizes. Exported so the transcript
 * prefilter can be a superset by construction instead of re-listing the
 * patterns and drifting from them.
 */
const REJECTION_PATTERNS: readonly RegExp[] = [
  new RegExp(`(architect|critic|codex|reviewer).*?(rejected|found issues|${NEGATION_CONTEXT}(not complete|incomplete))`, 'i'),
  new RegExp(`${NEGATION_CONTEXT}issues? (found|identified|detected)`, 'i'),
  /not yet complete/i,
  new RegExp(`${NEGATION_CONTEXT}missing.*?(implementation|feature|test)`, 'i'),
  new RegExp(`${NEGATION_CONTEXT}bug.*?(found|detected|identified)`, 'i'),
  new RegExp(`${NEGATION_CONTEXT}error.*?(found|detected|identified)`, 'i')
];

/**
 * True when the text contains any rejection wording at all. A superset test
 * only — `detectArchitectRejection` is what decides.
 */
export function hasRejectionSignal(text: string): boolean {
  return REJECTION_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Check if text contains architect rejection indicators
 */
export function detectArchitectRejection(text: string): { rejected: boolean; feedback: string } {
  for (const pattern of REJECTION_PATTERNS) {
    if (pattern.test(text)) {
      // Extract feedback (rough heuristic)
      const feedbackMatch = text.match(/(?:architect|critic|codex|reviewer|feedback|issue|problem|error|bug)[:\s]+([^.]+\.)/i);
      return {
        rejected: true,
        feedback: feedbackMatch ? feedbackMatch[1] : 'Architect found issues with the implementation.'
      };
    }
  }

  return { rejected: false, feedback: '' };
}
